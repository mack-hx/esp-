/**
 * @file flash.mjs
 * @brief 语音模块烧录适配层：串口枚举、烧录守卫、PlatformIO 烧录任务。
 *
 * 守卫原则：
 *   1. 只烧录本工具生成并由 manifest 标记 flashable 的工程目录；
 *   2. 只允许 /dev/cu.usb* 或 /dev/cu.wchusbserial* 形式的串口，且必须真实存在、未被占用；
 *   3. 必须由调用方显式确认（confirm === true）；
 *   4. 同一时间只允许一个烧录任务。
 * 守卫只保证“操作对象正确、可追溯”，不能替代用户核对实际接线。
 */

import { existsSync, mkdirSync, appendFileSync } from 'node:fs'
import { execFileSync, spawn } from 'node:child_process'
import path from 'node:path'

/** macOS 常见 USB 串口设备名（/dev 下的 cu.*） */
export const SERIAL_PORT_RE = /^\/dev\/cu\.(usbmodem|usbserial|wchusbserial|SLAB_USBtoUART)[A-Za-z0-9._-]*$/

/**
 * @brief 烧录守卫拒绝时抛出的错误，带机器可读 code 与 HTTP 状态。
 */
export class FlashGuardError extends Error {
  constructor(code, message, httpStatus = 409, extra = {}) {
    super(message)
    this.name = 'FlashGuardError'
    this.code = code
    this.httpStatus = httpStatus
    this.extra = extra
  }
}

/**
 * @brief 列出当前可用的 USB 串口。
 * @param {{devDir?:string}} opts
 * @returns {{path:string,name:string}[]}
 */
export function listSerialPorts({ devDir = '/dev' } = {}) {
  let names = []
  try {
    names = execFileSync('/bin/ls', ['-1', devDir], { encoding: 'utf8', timeout: 3000 }).split('\n')
  } catch {
    return []
  }
  return names
    .map((n) => n.trim())
    .filter((n) => SERIAL_PORT_RE.test(`/dev/${n}`))
    .sort()
    .map((n) => ({ path: `/dev/${n}`, name: n }))
}

/**
 * @brief 串口是否被其他进程占用。
 * @param {string} port
 * @returns {boolean}
 */
export function defaultPortBusy(port) {
  try {
    const out = execFileSync('/usr/sbin/lsof', ['-t', port], { encoding: 'utf8', timeout: 3000 }).trim()
    return out.length > 0
  } catch {
    // lsof 退出码 1 = 没有进程占用
    return false
  }
}

/** 默认烧录执行器：spawn pio run -d <projectDir> -t upload --upload-port <port> */
function defaultRunner(projectDir, port, onLine) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn('pio', ['run', '-d', projectDir, '-t', 'upload', '--upload-port', port], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: process.env,
      })
    } catch (e) {
      onLine(`[spawn 失败] ${e.message}`)
      resolve({ exitCode: 127 })
      return
    }
    const pipe = (buf) => {
      for (const line of String(buf).split(/\r?\n/)) {
        if (line.trim()) onLine(line)
      }
    }
    child.stdout.on('data', pipe)
    child.stderr.on('data', pipe)
    child.on('error', (e) => {
      onLine(`[spawn 错误] ${e.message}`)
      resolve({ exitCode: 127 })
    })
    child.on('close', (code) => resolve({ exitCode: code ?? 1 }))
  })
}

/**
 * @brief 管理烧录任务。注入 runner / portExists / portBusy 便于离线测试。
 */
export class FlashManager {
  constructor({
    generatedDir,
    logDir = null,
    pioBin = 'pio',
    runner = defaultRunner,
    portExists = existsSync,
    portBusy = defaultPortBusy,
    now = () => Date.now(),
    timeoutMs = 240000,
    maxJobs = 20,
  } = {}) {
    this.generatedDir = generatedDir
    this.logDir = logDir
    this.pioBin = pioBin
    this.runner = runner
    this.portExists = portExists
    this.portBusy = portBusy
    this.now = now
    this.timeoutMs = timeoutMs
    this.maxJobs = maxJobs
    this.jobs = new Map()
    this.activeJobId = null
    if (this.logDir) mkdirSync(this.logDir, { recursive: true, mode: 0o700 })
  }

  /**
   * @brief 校验并启动烧录任务。
   * @param {object} manifest 生成器写入的 manifest（已由调用方按 id 从磁盘读回）
   * @param {{port:string, confirm:boolean}} opts
   * @returns {{jobId:string, port:string}}
   */
  async start(manifest, { port, confirm } = {}) {
    if (!manifest || typeof manifest !== 'object') {
      throw new FlashGuardError('BAD_ARTIFACT', '生成物 manifest 无效', 400)
    }
    if (manifest.flashable !== true || manifest.flashable !== true || manifest.status === 'config-only') {
      throw new FlashGuardError(
        'NOT_FLASHABLE',
        `生成目标 ${manifest.target || '未知'} 仅输出配置包，不支持本工具直接烧录；请按包内说明在厂商平台生成固件`,
        422,
      )
    }
    if (confirm !== true) {
      throw new FlashGuardError('NEED_CONFIRM', '烧录会覆盖目标板原有固件，需要显式确认（confirm=true）', 428)
    }
    if (typeof port !== 'string' || !SERIAL_PORT_RE.test(port)) {
      throw new FlashGuardError('BAD_PORT', '串口路径不合法，只允许 /dev/cu.usb* 或 /dev/cu.wchusbserial*', 400)
    }
    if (!this.portExists(port)) {
      throw new FlashGuardError('NO_DEVICE', `未发现串口 ${port}，请确认语音模块已连接 USB 且串口驱动就绪`, 409, {
        ports: listSerialPorts(),
      })
    }
    if (this.portBusy(port)) {
      throw new FlashGuardError('PORT_BUSY', `串口 ${port} 正被其他进程占用（可能有人在监控或烧录），请先释放`, 409)
    }
    if (this.activeJobId) {
      const j = this.jobs.get(this.activeJobId)
      throw new FlashGuardError('BUSY', `已有烧录任务进行中（${j ? j.artifact : this.activeJobId}）`, 409, { jobId: this.activeJobId })
    }

    const id = `flash-${this.now()}-${Math.random().toString(36).slice(2, 8)}`
    const projectDir = path.resolve(this.generatedDir, manifest.id, 'firmware')
    const expectedRoot = path.resolve(this.generatedDir)
    if (!projectDir.startsWith(expectedRoot + path.sep) || !existsSync(path.join(projectDir, 'platformio.ini'))) {
      throw new FlashGuardError('ARTIFACT_MISSING', '生成物中缺少可烧录的 firmware 工程（platformio.ini）', 409)
    }

    const job = {
      id,
      artifact: manifest.id,
      target: manifest.target,
      port,
      state: 'running',
      exitCode: null,
      startedAt: this.now(),
      finishedAt: null,
      lines: [],
      logFile: this.logDir ? path.join(this.logDir, `${id}.log`) : null,
    }
    this.jobs.set(id, job)
    this.activeJobId = id
    this._trimJobs()

    const onLine = (line) => {
      if (job.lines.length < 2000) job.lines.push(line)
      if (job.logFile) {
        try {
          appendFileSync(job.logFile, line + '\n', { mode: 0o600 })
        } catch {
          // 日志写失败不影响烧录结果判断
        }
      }
    }

    // 异步执行，不阻塞 HTTP 响应
    Promise.resolve()
      .then(() => this.runner(projectDir, port, onLine, this.pioBin))
      .then((res) => {
        job.exitCode = typeof res?.exitCode === 'number' ? res.exitCode : 1
        job.state = job.exitCode === 0 ? 'success' : 'failed'
      })
      .catch((e) => {
        job.exitCode = 127
        job.state = 'failed'
        onLine(`[runner 异常] ${e.message}`)
      })
      .finally(() => {
        job.finishedAt = this.now()
        if (this.activeJobId === id) this.activeJobId = null
      })

    return { jobId: id, port }
  }

  /** @brief 读取任务快照（只返回最近 200 行日志）。 */
  getJob(jobId) {
    const j = this.jobs.get(jobId)
    if (!j) return null
    return { ...j, lines: j.lines.slice(-200) }
  }

  /** @brief 当前是否有烧录任务在运行。 */
  hasRunningJob() {
    return this.activeJobId !== null
  }

  _trimJobs() {
    while (this.jobs.size > this.maxJobs) {
      const oldest = this.jobs.keys().next().value
      if (oldest === this.activeJobId) break
      this.jobs.delete(oldest)
    }
  }
}
