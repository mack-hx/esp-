/**
 * @file balance.c
 * @brief 平衡控制串级控制器实现 (传感器 + 状态机 + 电机输出)
 * @author ESP32 平衡轮腿机器人
 */

#include "balance.h"
#include "terrain.h"
#include "hold_control.h"
#include "gravity_rates.h"
#include "esp_timer.h"
#include "param.h"
#include "speed_pid.h"
#include "steer_pid.h"
#include "lqr.h"
#include "pid.h"
#include "trim.h"
#include "mpu9250.h"
#include "encoder.h"
#include "odom.h"
#include "motor_driver.h"
#include "trace.h"
#include "servo.h"
#include "roll_compensator.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "onenet_client.h"
#include "nvs_flash.h"
#include "nvs.h"
#include <math.h>
#include <string.h>
#include "freertos/task.h"
#include "balance_math.h"

static const char *TAG = "BALANCE";

/* ========== 控制回路跟踪 (调试用) ==========
 * 采集 (trace_push) 只写内存环形缓冲, 打印在 trace 组件的独立任务里做 (core 0)。
 * 采样周期 10ms (100Hz); 串口波特率需 230400 (100 行/s × 约 125 字节)。
 *
 * 行格式 (固件 / 采集脚本 / 分析脚本 三方统一):
 *   TRACE t=1.234 pitch=-0.50 gyro=-12.3 out=8.0 tgt=0.20 spd=2.0
 *         yaw=0.0 pos=1.2 pos_out=0.0 kd=0.40 dt=10.0 st=2
 * CSV 表头: t_ms,pitch,gyro,out,tgt,spd,yaw,pos,pos_out,kd,dt,st */

/* 跟踪采样周期 (ms): 100Hz */
#define BAL_TRACE_PERIOD_MS 10

/* 蹲姿增益调度的腿角区间与倍率定义在 balance_math.h (离线测试共用)。 */

/* ================= 模块内部状态 ================= */

static bal_state_t s_state  = BAL_STATE_IDLE;
static bool        s_enabled = false;

/* 最近一周期数据快照
 * s_data     = 控制任务内部工作区, 只有控制任务写
 * s_data_pub = 对外发布的完整快照, 在临界区内一次性拷贝, 供 UI / 网页读
 * ⚠ 必须这样: bal_data_t 有多个 float, 不加锁会读到撕裂值 */
static bal_data_t s_data;
static bal_data_t s_data_pub;

static portMUX_TYPE s_data_mux = portMUX_INITIALIZER_UNLOCKED;

/* MPU9250 是否可用 (没接模块时控制任务仍要能跑, 只是没姿态数据) */
static bool s_mpu_ready = false;

/* 陀螺仪低通滤波状态 (一阶 IIR, 系数来自 param) */
static float s_gyro_lpf = 0.0f;
static bool  s_lpf_primed = false;

/* 航向角速度 (°/s, 左转为正) 与其低通状态 */
static hold_state_t s_hold;
static float s_yaw_rate = 0.0f;
static float s_yaw_lpf = 0.0f;
static bool  s_yaw_lpf_primed = false;

/* ========== 陀螺滤波: 不再用陷波 ==========
 * 曾经在陀螺后面串过二阶陷波 (15Hz 单节, 后来 11Hz+16Hz 级联) 去压结构共振,
 * 实测下来这个办法是错的:
 *   - 15Hz 单节陷波时, 站立自激在 10.5Hz (陷波下裙边, 相位 -46°)
 *   - 改成 11+16Hz 级联后, 站立/蹲姿自激都掉到 7.6~8.2Hz (11Hz 陷波下裙边, -69°)
 *   振荡频率跟着陷波裙边走, 说明它不是固定结构模态, 而是**陷波自身的相位滞后
 *   在环路里造出来的不稳定**。加陷波 = 把不稳定点往下搬, 越加越糟。
 * 结论: 陀螺只留一阶低通, 高频增益靠 lqr_kd 本身限制 (11/9 实测 kd=1.2 无陷波
 * 时静置 pitch ±0.50°/gyro ±6.9, 是干净的)。 */

/* 本周期算出的配平补偿量 (°), 供 UI / 网页观察 */
#define BAL_TRIM_SLEW_DPS 20.0f  /* 俯仰配平量变化上限 (°/s) */
static float s_trim_comp = 0.0f;
static float s_terrain;
static float s_speed_error_weight;
static float s_last_command, s_handoff_left;
static float s_speed_lag;
static uint8_t s_left_pwm, s_right_pwm;

/* 位置环的轮速阻尼项 (%), 直接叠加在平衡环输出上 (不随蹲姿缩放) */
static float s_wheel_damp = 0.0f;

/* 低通后的车身倾角 (°), 坡度前馈用 */
static float s_slope_lpf = 0.0f;

/* 已连续满足门控条件的累计时长 (ms); 任何条件不满足立即清零 */
static float s_arm_hold_ms = 0.0f;

/* ========== 速度环 / 差速环 的目标与测量 ==========
 * 全部用"**前进为正**"的轮速 (rpm):
 *   s_tgt_avg   = 两轮平均目标轮速 (前进为正)
 *   s_tgt_diff  = 左轮 − 右轮 的目标差 (前进为正, 左轮更快为正)
 *   s_speed_fwd = 两轮平均实测轮速 (前进为正)
 *   s_diff_fwd  = 左轮 − 右轮 的实测差 (前进为正)
 * 目标与实测之间用斜坡连接 (见 BAL_SPD_RAMP_*), 免得目标跳变导致猛冲。 */
static float s_tgt_avg      = 0.0f;   /* 斜坡后的实际目标 */
static float s_tgt_diff     = 0.0f;   /* 斜坡后的实际目标差 */

/* 位置保持环: 锚点位置 → 目标倾角, 与速度环按权重混合
 * s_pos_target_cm = 锚点位置 (cm, 前进为正): 斜坡后目标轮速非 0 时跟随当前位置,
 *                   目标退到 0 后冻结, 车被推离锚点时位置环把它拉回 */
static float s_pos_target_cm = 0.0f;

/* ========== 轮速统计 (10 周期滑动窗口, 定义见 balance_math.h) ==========
 * 换算公式: rpm = 脉冲数 × 60 / (实测窗口秒数 × 44 × gear)
 *   44 = 编码器每转脉冲数 (装在电机轴上), gear = 减速比 (默认 30)
 *   实测窗口秒数 = 首槽采样时刻到当前时刻, 控制周期抖动时按真实时间折算。
 * 量化台阶 (1 个脉冲对应多少 rpm) 依赖 gear: 100ms 窗口 0.45 rpm。
 * 不走 encoder_get_rpm(): 它的快照状态与 UI 编码器页共用。 */
static int   s_enc_last_cnt[2] = {0, 0};  /* 上个周期末的编码器计数值 */
static balance_rpm_window_t s_rpm_win;
static float s_rpm_raw[2]      = {0.0f, 0.0f}; /* 编码器空间的轮速 (左/右) */
static float s_speed_fwd       = 0.0f;   /* 实测平均轮速 (前进为正, rpm) */
static float s_diff_fwd        = 0.0f;   /* 实测 左−右 轮速差 (前进为正, rpm) */

/* ========== 遥控指令 (App 方向键) ==========
 * 现在只用来设目标轮速 (走速度环), 平衡环全程在线。
 * 平衡没开 (车没起立) 时才退回开环直驱, 方便单独调电机/编码器。 */
static bal_move_t s_move_dir   = BAL_MOVE_STOP;
static int8_t     s_move_level = 0;

/* ========== 起立软启动 ==========
 * 输出限幅 (%), 进入平衡状态后从 BAL_RAMP_START_PCT 慢慢放开到 100% */
static float s_out_ramp = BAL_RAMP_START_PCT;

/* ========== 配平零点 (°) ==========
 * 配平 = 记录"车摆正时的 pitch", 之后平衡环以这个角度为 0。
 * 与配平表 (腿角 → pitch) 是两回事: 表管"腿的角度带来的偏移",
 * 零点管"整体安装/摆放的基准角"。 */
static float s_pitch_zero = 0.0f;
static float s_roll_zero = 0.0f;   /* Roll 零点 (°), 配平时同步标定 */
/* 修正链里扣掉配平表补偿、但**还没扣零点**的 pitch (配平采样要用) */
static float s_pitch_corr = 0.0f;
/* 原始 roll (未扣零点), 配平采样要用 */
static bool s_roll_fresh;
static float s_roll_corr = 0.0f;

/* 配平采样状态: 控制任务连续采 CALIB_SAMPLES 个点取平均 */
#define CALIB_SAMPLES   50          /* 50 个点 × 10ms = 0.5s */
static int   s_calib_count  = 0;
static float s_calib_sum_p  = 0.0f;   /* pitch 累加器 */
static float s_calib_sum_r  = 0.0f;   /* roll 累加器 */
static bool  s_calib_active = false;

/* 配平零点的 NVS 存放位置 (namespace "bal", key "pz" / "rz") */
#define BAL_NVS_NS        "bal"
#define BAL_NVS_KEY_PITCH_ZERO  "pz"
#define BAL_NVS_KEY_ROLL_ZERO   "rz"

/* ================= 内部辅助 ================= */

/**
 * @brief 从 NVS 读配平零点 (pitch + roll)
 * @note  存成整数 (角度×10), 避免 float 存 NVS 的对齐问题
 */
static void balance_load_zero(void)
{
    nvs_handle_t h;
    if (nvs_open(BAL_NVS_NS, NVS_READONLY, &h) != ESP_OK) {
        s_pitch_zero = 0.0f;
        s_roll_zero = 0.0f;
        return;
    }
    int16_t vp = 0, vr = 0;
    esp_err_t ret_p = nvs_get_i16(h, BAL_NVS_KEY_PITCH_ZERO, &vp);
    esp_err_t ret_r = nvs_get_i16(h, BAL_NVS_KEY_ROLL_ZERO, &vr);
    nvs_close(h);

    s_pitch_zero = (ret_p == ESP_OK) ? ((float)vp / 10.0f) : 0.0f;
    s_roll_zero  = (ret_r == ESP_OK) ? ((float)vr / 10.0f) : 0.0f;
    ESP_LOGI(TAG, "已载入配平零点: pitch=%.1f° roll=%.1f°", 
             (double)s_pitch_zero, (double)s_roll_zero);
}

/**
 * @brief 把配平零点写进 NVS (pitch + roll)
 */
static void balance_save_zero(void)
{
    nvs_handle_t h;
    esp_err_t ret = nvs_open(BAL_NVS_NS, NVS_READWRITE, &h);
    if (ret != ESP_OK) {
        ESP_LOGE(TAG, "配平零点保存失败: NVS 打开失败 (%s)", esp_err_to_name(ret));
        return;
    }
    int16_t vp = (int16_t)lrintf(s_pitch_zero * 10.0f);
    int16_t vr = (int16_t)lrintf(s_roll_zero * 10.0f);
    ret = nvs_set_i16(h, BAL_NVS_KEY_PITCH_ZERO, vp);
    if (ret == ESP_OK) ret = nvs_set_i16(h, BAL_NVS_KEY_ROLL_ZERO, vr);
    if (ret == ESP_OK) ret = nvs_commit(h);
    nvs_close(h);

    if (ret != ESP_OK) {
        ESP_LOGE(TAG, "配平零点保存失败: %s", esp_err_to_name(ret));
    }
}

/**
 * @brief 从 param 表读出所有控制参数, 配置各控制环
 * @note  各环自己的增益/限幅常量都在 user/pid/ 各自的模块里, 这里只转调。
 */
static void balance_load_params(void)
{
    speed_pid_load_params();     /* 速度环 */
    steer_pid_load_params();     /* 转向环 */
    lqr_set_pos_gains(param_get_float(PARAM_LQR_KX),
                      param_get_float(PARAM_LQR_KV),
                      param_get_float(PARAM_LQR_AMAX));  /* LQR 位置项 */
}

/**
 * @brief 清空各控制环的积分状态
 */
static void balance_reset_pid(void)
{
    speed_pid_reset();
    steer_pid_reset();
    lqr_pos_integral_reset();
    s_lpf_primed = false;
    /* 目标轮速也归零: 摔倒 / 停机时不能还挂着"往前走"的目标 */
    s_tgt_avg  = 0.0f;
    s_tgt_diff = 0.0f;
    s_speed_error_weight = 0.f;
    s_last_command = s_handoff_left = 0.f;
    s_speed_lag = s_speed_fwd;
    s_hold = (hold_state_t){0};
    s_yaw_lpf_primed = false;
}

/**
 * @brief 按腿指令角查表并限制俯仰配平量的变化速度。
 * @param left,right 叠加横滚偏置后的左右腿指令角 (°)
 * @param phi_home 配平参考腿角 (°)
 * @param dt 控制周期 (s)
 * @return 本周期实际采用的俯仰配平量 (°)
 */
static float balance_trim_compensation(float left, float right, float phi_home, float dt)
{
    static bool initialized = false;
    float target = .5f * (trim_pitch(left, phi_home) + trim_pitch(right, phi_home));
    if (!initialized) {
        s_trim_comp = target;
        initialized = true;
    } else {
        float step = BAL_TRIM_SLEW_DPS * dt;
        s_trim_comp += fminf(fmaxf(target - s_trim_comp, -step), step);
    }
    return s_trim_comp;
}

/**
 * @brief 计算蹲姿增益倍率 (按当前腿角在站姿与蹲姿之间线性过渡)
 * @param crouch_k 蹲姿处的倍率 (站姿另行修正)
 * @return 该通道的增益倍率
 * @note  腿角取两路舵机的逻辑角 (镜像安装, 两路相同), 用 SERVO_1 即可
 */
static float balance_posture_gain(float crouch_k)
{
    float ang = (float)servo_get_angle(SERVO_1);
    return balance_drive_gain(ang, crouch_k);
}

/* PCNT 达到高/低限时硬件清零。两个采样点间的正常增量小于半个限值。 */
static int balance_encoder_delta(int current, int previous)
{
    return balance_encoder_delta_wrap(current, previous,
                                      ENCODER_PCNT_HIGH_LIMIT, ENCODER_PCNT_LOW_LIMIT);
}

/* 轮速取最近 10 个采样间隔的总脉冲数，分母使用该窗口的实测时长。 */
static void balance_update_rpm(int d1, int d2, int64_t now_us, float gear)
{
    balance_rpm_window_push(&s_rpm_win, d1, d2, now_us, gear, s_rpm_raw);
}

/**
 * @brief 读传感器, 填到 s_data 的输入段
 * @note  MPU 没接时姿态/角速度填 0, 不阻塞控制任务
 */
static void balance_read_sensors(float dt)
{
    /* --- MPU9250: 姿态角 + 角速度, 一次 I2C 读同时拿到 ---
     * ⚠ 不能分两次调 get_euler_angle() 和 read_gyro(): 那是两次独立的
     *   I2C 事务, 数据不同时刻。平衡环的 D 项(角速度阻尼)依赖姿态角与
     *   角速度的严格对应, 错位会让阻尼失准甚至激起振荡。 */
    s_left_pwm = servo_get_pwm_angle(SERVO_1);
    s_right_pwm = servo_get_pwm_angle(SERVO_2);
    if (s_mpu_ready) {
        euler_angle_t euler = {0};
        mpu9250_axis_t gyro = {0};

        if (mpu9250_get_pose(&euler, &gyro) == ESP_OK) {
            float comp = balance_trim_compensation(s_left_pwm, s_right_pwm,
                                                   param_get_float(PARAM_SERVO_CENTER), dt);

            s_data.pitch_raw = euler.pitch;
            s_data.roll      = euler.roll;  /* 横滚角存入全局状态 */
            s_data.roll_raw  = euler.roll;  /* 原始横滚角 (未扣零点) */
            s_pitch_corr     = euler.pitch - comp;   /* 配平采样用 */
            s_data.pitch     = s_pitch_corr - s_pitch_zero;
            s_data.trim_comp = comp;

            gravity_rates_t rates = gravity_rates(euler.pitch, euler.roll, gyro.x, gyro.y, gyro.z);
            float rate = rates.pitch * GYRO_PITCH_SIGN;

            /* 一阶低通滤高频噪声。系数越小越平滑但延迟越大,
             * 延迟大了阻尼会变弱 —— 这是个权衡, gyro_lpf 滑块就是调它 */
            float a = param_get_float(PARAM_GYRO_LPF);
            if (!s_lpf_primed) {
                s_gyro_lpf   = rate;
                s_lpf_primed = true;
            } else {
                s_gyro_lpf += a * (rate - s_gyro_lpf);
            }
            /* 不再串陷波: 陷波的相位滞后会在自己的裙边上造出新的自激,
             * 详见文件顶部"陀螺滤波"的说明。高频增益由 lqr_kd 本身限制 */
            s_data.gyro = s_gyro_lpf;

            float yaw_rate = rates.yaw * GYRO_YAW_SIGN;
            if (!s_yaw_lpf_primed) {
                s_yaw_lpf = yaw_rate;
                s_yaw_lpf_primed = true;
            } else {
                s_yaw_lpf += dt / (.045f + dt) * (yaw_rate - s_yaw_lpf);
            }
            s_yaw_rate = s_yaw_lpf;
            
            /* Roll 角更新到舵机补偿模块 (扣配平零点, 正值=右侧高) */
            s_roll_corr = euler.roll;                   /* 配平采样用 */
            servo_set_roll_angle(s_roll_corr - s_roll_zero);
            s_roll_fresh = true;
        }
    } else {
        s_data.pitch     = 0.0f;
        s_data.gyro      = 0.0f;
        s_data.pitch_raw = 0.0f;
        s_data.roll_raw  = 0.0f;
        s_data.trim_comp = 0.0f;
        s_yaw_rate       = 0.0f;
        s_yaw_lpf_primed = false;
    }

    /* --- 编码器: 每周期取增量 (里程计) + 100ms 滑动窗口统计轮速 ---
     * 台阶大小依赖 gear 参数 (见上面那段注释)。
     * 自己记快照, 不走 encoder_get_rpm(): 它与 UI 编码器调试页共用同一份状态。
     * 计数每周期 (10ms) 取一次: 里程计速度反馈 (位置保持环的阻尼项) 需要它。 */
    float gear = param_get_float(PARAM_ENCODER_GEAR);
    if (gear < 0.01f) gear = 0.01f;      /* 防除零 */

    {
        int c1 = encoder_get_count(ENCODER_1);
        int c2 = encoder_get_count(ENCODER_2);
        int d1 = balance_encoder_delta(c1, s_enc_last_cnt[0]);
        int d2 = balance_encoder_delta(c2, s_enc_last_cnt[1]);
        s_enc_last_cnt[0] = c1;
        s_enc_last_cnt[1] = c2;

        odom_update((int)(BAL_ENC_FWD_SIGN * d1),
                    (int)(BAL_ENC_FWD_SIGN * d2));

        balance_update_rpm(d1, d2, esp_timer_get_time(), gear);
    }

    /* 换算成"前进为正": 编码器正方向 = 车尾方向, 要取反 (见 balance.h) */
    float fwd_l = BAL_ENC_FWD_SIGN * s_rpm_raw[0];
    float fwd_r = BAL_ENC_FWD_SIGN * s_rpm_raw[1];
    s_speed_fwd = (fwd_l + fwd_r) * 0.5f;    /* 两轮平均 */
    s_diff_fwd  = fwd_l - fwd_r;             /* 左 − 右 */

    s_data.speed = s_speed_fwd;
}

/**
 * @brief 摔倒检测
 * @param pitch 修正后姿态角 (°)
 * @return true=判定摔倒
 * @note  超过 param 的 ang_limit 就认为车已经倒了, 立刻停电机。
 *        宁可误停 (车还立着但先不跑) 也不能不停 (车倒了还在输出把电机烧了)
 */
static bool balance_check_fallen(float pitch)
{
    float limit = param_get_float(PARAM_ANGLE_LIMIT);
    return (pitch > limit) || (pitch < -limit);
}

/* ================= 启动门控 (arm gate) =================
 * 门控要求**连续满足** 3 个条件一段时间才放行:
 *     1) 倾角在 arm_pitch 以内
 *     2) 角速度在 arm_rate 以内
 *     3) 持续 arm_time 毫秒      (默认 500ms)
 * 期间电机保持刹车, 传感器和姿态融合照常跑。
 */

/**
 * @brief 重置门控计时 (enable / 摔倒 / 关闭控制时调用)
 */
static void balance_arm_reset(void)
{
    s_arm_hold_ms = 0.0f;
}

/**
 * @brief 开机以来的秒数
 * @return 秒
 * @note  物模型里 armed / fallen 事件的 time 参数单位是"秒" (不是毫秒),
 *        平台会按上限校验, 发毫秒会被拒收。
 */
static int64_t balance_uptime_sec(void)
{
    return (int64_t)(xTaskGetTickCount() / configTICK_RATE_HZ);
}

/**
 * @brief 判断当前姿态是否**瞬时**满足门控条件
 * @return true=满足
 * @note  与"持续了多久"无关, 那部分由 s_arm_hold_ms 累积
 */static bool balance_arm_conditions_ok(void)
{
    float pitch_lim = param_get_float(PARAM_ARM_PITCH);
    float rate_lim  = param_get_float(PARAM_ARM_RATE);

    /* 用 !(x <= lim) 而不是 (x > lim): NaN 的比较永远返回 false,
     * 不能让"数据坏了"被当成"条件通过" */
    if (!s_roll_fresh || fabsf(s_speed_fwd) + .5f * fabsf(s_diff_fwd) > 5.f) return false;
    if (!(fabsf(s_data.pitch) <= pitch_lim)) return false;
    if (!(fabsf(s_data.gyro)  <= rate_lim))  return false;
    return true;
}

/**
 * @brief 状态机
 * @param dt 控制周期 (秒)
 */
static void balance_state_machine(float dt)
{
    bool fallen = balance_check_fallen(s_data.pitch);

    if (s_state != BAL_STATE_BALANCING) s_pos_target_cm = odom_get_position_cm();
    switch (s_state) {
        case BAL_STATE_IDLE:
            break;   /* 未启用, 什么都不做 */

        case BAL_STATE_STANDBY:
            if (fallen) {
                /* 已歪到摔的阈值, 门控没意义, 只等人扶正 */
                balance_arm_reset();
            } else if (balance_arm_conditions_ok()) {
                float need = param_get_float(PARAM_ARM_TIME);
                if (need <= 0.0f) {
                    s_state = BAL_STATE_BALANCING;     /* 配置为 0 = 不等待 */
                        ESP_LOGI(TAG, "姿态正常 (门控已跳过), 进入平衡状态");
                        if (mqtt_client_is_connected()) {
                            char params[64];
                            int n = snprintf(params, sizeof(params),
                                "{\"time\":{\"value\":%lld}}", (long long)balance_uptime_sec());
                            if (n > 0) mqtt_client_post_event("armed", params);
                        }
                } else {
                    s_arm_hold_ms += dt * 1000.0f;
                    if (s_arm_hold_ms >= need) {
                        s_state = BAL_STATE_BALANCING;
                        ESP_LOGI(TAG, "连续稳定 %.0fms, 进入平衡状态",
                                 (double)s_arm_hold_ms);
                        if (mqtt_client_is_connected()) {
                            char params[64];
                            int n = snprintf(params, sizeof(params),
                                "{\"time\":{\"value\":%lld}}", (long long)balance_uptime_sec());
                            if (n > 0) mqtt_client_post_event("armed", params);
                        }
                    }
                }
            } else {
                /* 任一条件不满足, 计时清零重来 */
                balance_arm_reset();
            }
            break;

        case BAL_STATE_BALANCING:
            if (fallen) {
                s_state = BAL_STATE_FALLEN;
                ESP_LOGW(TAG, "检测到摔倒 (pitch=%.1f°), 停电机", (double)s_data.pitch);
                /* 这里不能调 balance_emergency_stop(): 它会把 s_enabled 清掉,
                 * FALLEN→STANDBY→BALANCING 的自动恢复路径就走不到了。
                 * 摔倒只需要刹车 + 清积分。 */
                balance_reset_pid();
                balance_clear_move();
                motor_brake_all();
                servo_hold_pose();
                s_out_ramp = BAL_RAMP_START_PCT;   /* 下次起立重新从缓启动 */
                if (mqtt_client_is_connected()) {
                    char params[128];
                    /* 物模型里 fallen 的 pitch 步长是 1 (整数), time 单位是秒,
                     * 所以 pitch 取整、time 用开机秒数, 否则平台拒收整个事件。 */
                    int n = snprintf(params, sizeof(params),
                        "{\"pitch\":{\"value\":%ld},\"time\":{\"value\":%lld}}",
                        (long)lrintf(s_data.pitch),
                        (long long)balance_uptime_sec());
                    if (n > 0) mqtt_client_post_event("fallen", params);
                }
            }
            break;

        case BAL_STATE_FALLEN:
            /* 等人把车扶正才重新进待机, 且门控重新计时, 不能一扶正就冲 */
            if (!fallen) {
                s_state = BAL_STATE_STANDBY;
                balance_arm_reset();
                ESP_LOGI(TAG, "车已扶正, 等待连续稳定后重新启动");
            }
            break;

        default:
            break;
    }
}

/**
 * @brief 走路目标轮速的上限 (rpm)
 * @return 上限值
 * @note 优先用参数表里的 move_rpm_max (App 参数页可实时调),
 *       为 0 时退回代码里的兜底值 BAL_MOVE_RPM_MAX。
 *       目标轮速越大, 速度环要求的车身倾角越大,
 *       而倾角被 SPD_PID_WALK_PITCH_MAX (7°) 卡着。
 */
static float balance_move_rpm_max(void)
{
    float v = param_get_float(PARAM_MOVE_RPM_MAX);
    return (v > 0.1f) ? v : BAL_MOVE_RPM_MAX;
}

/**
 * @brief 遥控指令 → 目标轮速 (前进为正)
 * @param dir      方向
 * @param level    档位百分比 (20/40/60/80)
 * @param out_avg  [出参] 两轮平均目标轮速 (前进为正, rpm); 前进/后退用它
 * @param out_diff [出参] 左轮 − 右轮 的目标差 (前进为正, rpm); 转向用它
 *
 * @note  前进/后退: 两轮同向 → 平均 = ±rpm, 差 = 0
 *       左/右转: 两轮反向 (原地转) → 平均 = 0, 差 = ±2×rpm
 */
static void balance_move_targets(bal_move_t dir, int8_t level,
                                 float *out_avg, float *out_diff)
{
    /* ⚠ 上限走参数表 (move_rpm_max), 不是写死的宏 —— App 上能实时调 */
    float rpm  = (float)level * balance_move_rpm_max() / 100.0f;
    float avg  = 0.0f;
    float diff = 0.0f;

    switch (dir) {
        case BAL_MOVE_FWD:   avg  =  rpm; break;
        case BAL_MOVE_BACK:  avg  = -rpm; break;
        case BAL_MOVE_LEFT:  diff =  2.0f * rpm; break;
        case BAL_MOVE_RIGHT: diff = -2.0f * rpm; break;
        default: break;
    }
    *out_avg  = avg;
    *out_diff = diff;
}

/**
 * @brief 由遥控指令算出目标轮速, 并用斜坡逼近
 * @param dt 控制周期 (秒)
 * @note  目标轮速一阶斜坡: 起步时目标不会瞬间跳到 80 rpm;
 *        松手时目标慢慢退到 0, 车自然减速站稳。
 *
 * @note  指令 (s_move_dir / s_move_level) 由 MQTT 任务写, 这里只读。
 * @note  锚点位置 s_pos_target_cm: 斜坡后的平均目标轮速非 0 时跟随当前位置,
 *        目标退到 0 的那一周期起冻结。
 */
static void balance_update_target(float dt)
{
    /* 指令 → 目标轮速 (前进为正) */
    float cmd_avg = 0.0f;
    float cmd_diff = 0.0f;
    balance_move_targets(s_move_dir, s_move_level, &cmd_avg, &cmd_diff);

    /* 没在平衡状态时目标一律归零 (门控没过 / 摔倒 / 没起立) */
    if (s_state != BAL_STATE_BALANCING) {
        cmd_avg = 0.0f;
        cmd_diff = 0.0f;
    }

    float standing = fminf(1.f, fmaxf(0.f, (70.f - servo_get_angle(SERVO_1)) / 30.f));
    if (cmd_avg != s_last_command) {
        speed_pid_reset();
        s_last_command = cmd_avg;
        s_handoff_left = .18f;
    }
    float step_up = (BAL_SPD_RAMP_UP - 10.f * standing) * dt;
    float step_down = BAL_SPD_RAMP_DOWN * dt;
    s_tgt_avg  = terrain_ramp(s_tgt_avg,  cmd_avg,  step_up, step_down);
    s_tgt_diff = terrain_ramp(s_tgt_diff, cmd_diff, (150.f-50.f*standing)*dt, step_down);

    /* --- 锚点位置: 非平衡态或目标轮速非 0 时跟随当前位置, 否则冻结 --- */
    s_pos_target_cm = hold_anchor(s_pos_target_cm, odom_get_position_cm(), s_tgt_avg,
                                  s_state == BAL_STATE_BALANCING);
}

/**
 * @brief 位置保持环: 锚点误差 + 里程计速度 → 目标倾角
 * @param dt 控制周期 (秒)
 * @return 目标倾角 (°, 前倾为正); 非平衡态返回 0
 */
static float balance_update_position(float dt)
{
    float cur = odom_get_position_cm();
    s_data.position_cm = cur;

    if (s_state != BAL_STATE_BALANCING) {
        s_data.pos_out = 0.0f;
        lqr_pos_integral_reset();
        return 0.0f;
    }

    float err = s_pos_target_cm - cur;
    float vel = odom_get_velocity_cmps();
    int pose = servo_get_angle(SERVO_1);
    float lean = lqr_pos_lean(err, vel) + lqr_pos_integral(dt, err, vel);
    float low = fmaxf(0.f, 1.f - fmaxf(0.f, fabsf(vel)-LQR_VEL_LO)/(LQR_VEL_HI-LQR_VEL_LO));
    lean -= .03f * vel * low;
    lean += hold_trim(&s_hold,dt,err,vel,s_data.gyro,servo_get_roll_angle(),pose,
                      s_tgt_avg == 0.f && s_tgt_diff == 0.f && s_roll_fresh);
    s_data.pos_out = terrain_lean(fminf(fmaxf(lean, -LQR_LEAN_MAX), LQR_LEAN_MAX), s_terrain);
    return s_data.pos_out;
}

/**
 * @brief 跑一次串级控制运算并输出到电机
 * @param dt 控制周期 (秒)
 * @note  驱动方式: **双轮同向** (平衡环) + 可选的**差速** (转向环)。
 *        车往前倒 (pitch < 0) 时两个轮子都往"追着倒的方向"转。
 */
static void balance_control_step(float dt)
{
    balance_load_params();

    /* --- 起立软启动: 输出限幅慢慢放开到 100% ---
     * 刚起立时车还歪着, PID 输出会直接顶格 → 电机猛冲。
     * 这里先把限幅压在 BAL_RAMP_START_PCT, 再按 BAL_RAMP_TIME_MS 放开。 */
    if (s_state == BAL_STATE_BALANCING && s_out_ramp < 100.0f) {
        float rate = (100.0f - BAL_RAMP_START_PCT) / (BAL_RAMP_TIME_MS / 1000.0f);
        s_out_ramp += rate * dt;
        if (s_out_ramp > 100.0f) s_out_ramp = 100.0f;
    }

    /* --- 目标轮速斜坡 (App 方向键 → 目标轮速) --- */
    balance_update_target(dt);

    /* --- 外环: 速度环与位置环按斜坡后目标轮速加权混合 ---
     * w = min(1, |目标轮速| / BAL_POS_BLEND_RPM); 本工程 pitch 前倾为负,
     * 速度环输出已按此约定, 位置环输出前倾为正, 故取负号。
     * w=0 时位置环独占, 速度环清零 (不留积分)。 */
    float mismatch = terrain_speed_error(s_speed_fwd, s_diff_fwd, s_tgt_avg, s_tgt_diff);
    s_speed_error_weight = terrain_follow_error(s_speed_error_weight, mismatch, dt);
    if (s_speed_error_weight > .9f) {
        speed_pid_reset();
    }
    float pos_lean = balance_update_position(dt);
    float w = fabsf(s_tgt_avg) / BAL_POS_BLEND_RPM;
    if (w > 1.0f) w = 1.0f;

    w = w * w * (3.0f - 2.0f * w);
    s_speed_lag += dt/(.08f+dt) * (s_speed_fwd-s_speed_lag);
    float spd_pitch = 0.0f;
    if (w > 0.0f) {
        /* 匀速附近减弱速度反馈，超速时恢复全量。 */
        float gain = .8f + .2f*fminf(1.f, fmaxf(0.f, (fabsf(s_speed_fwd-s_tgt_avg)-30.f)/25.f));
        spd_pitch = gain * speed_pid_update(dt, s_speed_fwd, s_tgt_avg) - s_hold.bias;
    } else {
        speed_pid_reset();
    }
    float target_pitch = w * spd_pitch - (1.0f - w) * pos_lean;

    /* --- 坡度前馈 ---
     * 平衡环把车身姿态锁在目标倾角上, 所以低通后的实际倾角就是坡上
     * 必须常驻的那个倾角。行走时按比例补进目标:
     * 上坡 (pitch<0) 多给前倾 → 爬得动; 下坡 (pitch>0) 多给后仰 → 刹得住。
     * 停车时把低通跟到当前值, 下次起步不继承旧坡度。 */
    if (w > 0.0f) {
        float a = dt / (SLOPE_FF_LPF_TAU + dt);
        s_slope_lpf += a * (s_data.pitch - s_slope_lpf);
        float ff = SLOPE_FF_K * s_slope_lpf;
        if (ff >  SLOPE_FF_MAX) ff =  SLOPE_FF_MAX;
        if (ff < -SLOPE_FF_MAX) ff = -SLOPE_FF_MAX;
        target_pitch += ff;
    } else {
        s_slope_lpf = s_data.pitch;
    }

    /* 安全阀: 倾角设定点上限 = max(走路上限, 位置环上限), 防止外环把车放倒 */
    const float pitch_cap = fmaxf(SPD_PID_WALK_PITCH_MAX, LQR_LEAN_MAX);
    if (target_pitch >  pitch_cap) target_pitch =  pitch_cap;
    if (target_pitch < -pitch_cap) target_pitch = -pitch_cap;

    if (s_roll_fresh && s_tgt_diff == 0.f)
        target_pitch = terrain_approach(target_pitch, s_speed_fwd, s_speed_lag,
                                        s_tgt_avg, s_diff_fwd, servo_get_roll_angle());
    target_pitch = terrain_handoff(s_data.target_pitch, target_pitch, dt, s_handoff_left,
                                   s_data.pitch, s_data.gyro, s_speed_fwd);
    s_handoff_left = fmaxf(0.f, s_handoff_left-dt);
    s_data.target_pitch = terrain_brake_limit(target_pitch, s_terrain, s_speed_error_weight, w,
        s_speed_fwd, s_tgt_avg, s_diff_fwd, s_tgt_diff, s_roll_fresh ? servo_get_roll_angle() : 6.f);

    bool straight = s_state == BAL_STATE_BALANCING && s_roll_fresh &&
                    fabsf(s_tgt_diff) < .01f &&
                    (fabsf(s_tgt_avg) > 1.f || fabsf(s_speed_fwd) > 4.f);
    bool reliable = fabsf(s_data.gyro) < 45.f && fabsf(servo_get_roll_angle()) < 28.f &&
                    s_speed_error_weight < .8f;
    float yaw_tgt = s_tgt_diff + hold_steer(&s_hold,s_yaw_rate,dt,straight,reliable);
    float yaw = steer_pid_update(dt, s_diff_fwd, yaw_tgt);
    s_data.yaw_out = yaw;

    /* --- 内环: LQR 倾角/角速度反馈 → 电机输出 ---
     * 蹲姿按腿角分别缩放 P / D: P 决定顶不顶得动, D 决定抖不抖 */
    float damping = hold_damping(&s_hold,s_data.gyro,s_data.pitch,dt);
    s_data.bal_out = lqr_balance_out(s_data.pitch - s_data.target_pitch, s_data.gyro,
                                     balance_posture_gain(BAL_GAIN_CROUCH_KP),
                                     balance_posture_gain(BAL_GAIN_CROUCH_KD) * damping);
    /* 轮速阻尼: 刹车不走倾角, 直接反拉电机 (不随蹲姿缩放, 蹲姿也要刹得住) */
    s_data.bal_out += s_wheel_damp;

    /* --- 执行: 双轮同向输出 (+ 差速) ---
     * BAL_MOTOR_SIGN 烘焙在代码里 (不在网页上可调):
     * 改电机装配方向后, 要改的是 balance.h 的宏, 然后重烧固件。
     * 详见 balance.h 的方向常量说明。 */
    float out = s_data.bal_out * BAL_MOTOR_SIGN;

    float out_max = param_get_float(PARAM_MOTOR_OUT_MAX);

    /* --- 叠加差速 (转向) ---
     * 差速为正 = 左轮更快 = 左轮输出更小 (电机输出负 = 往车头 = 前进) */
    float out_a = out;
    float out_b = out;
    if (BAL_MOTOR_A_IS_LEFT) { out_a = out - yaw; out_b = out + yaw; }
    else                     { out_a = out + yaw; out_b = out - yaw; }

    /* 每轮限幅: 取"总输出上限"与"起立软启动限幅"中更小的一个 */
    float out_lim = fminf(out_max, s_out_ramp);
    if (out_a >  out_lim) out_a =  out_lim;
    if (out_a < -out_lim) out_a = -out_lim;
    if (out_b >  out_lim) out_b =  out_lim;
    if (out_b < -out_lim) out_b = -out_lim;

    /* 每轮独立计算超速；反向制动和主动转向的目标差速保留。 */
    float side_a = BAL_MOTOR_A_IS_LEFT ? .5f : -.5f;
    float residual = 2.f * side_a * (s_diff_fwd - s_tgt_diff);
    out_a = hold_drive(out_a, s_speed_fwd + side_a*s_diff_fwd, s_tgt_avg + side_a*s_tgt_diff,
                       residual, s_data.pitch, s_data.gyro);
    out_b = hold_drive(out_b, s_speed_fwd - side_a*s_diff_fwd, s_tgt_avg - side_a*s_tgt_diff,
                       -residual, s_data.pitch, s_data.gyro);
    s_data.motor_a = (int8_t)out_a;
    s_data.motor_b = (int8_t)out_b;

    /* 死区补偿: 每周期写入, 网页拖滑块立刻生效。
     * 作用: 让极小的非零输出也能真正推动电机, 消除平衡点附近的
     * "慢慢爬行 + 突然突跳"。0 输出和制动不受影响。 */
    motor_set_deadband((int8_t)param_get_float(PARAM_MOTOR_DEADBAND));

    if (s_state == BAL_STATE_BALANCING) {
        motor_set_speed_both(s_data.motor_a, s_data.motor_b);
    } else {
        motor_brake_all();
    }
}

/**
 * @brief 把"方向 + 档位"换算成两轮的 PWM 值
 * @param dir   方向
 * @param level 档位百分比 (正数)
 * @param out_a [出参] 电机 A (左轮) PWM
 * @param out_b [出参] 电机 B (右轮) PWM
 * @note  前进/后退 = 两轮同向; 左转/右转 = 两轮反向 (原地转向)
 */
static void balance_move_wheels(bal_move_t dir, int8_t level,
                                int8_t *out_a, int8_t *out_b)
{
    int8_t sa = 0;
    int8_t sb = 0;

    switch (dir) {
        case BAL_MOVE_FWD:   sa =  level; sb =  level; break;
        case BAL_MOVE_BACK:  sa = -level; sb = -level; break;
        case BAL_MOVE_LEFT:
            if (BAL_MOTOR_A_IS_LEFT) { sa = -level; sb =  level; }
            else                     { sa =  level; sb = -level; }
            break;
        case BAL_MOVE_RIGHT:
            if (BAL_MOTOR_A_IS_LEFT) { sa =  level; sb = -level; }
            else                     { sa = -level; sb =  level; }
            break;
        default:
            sa = 0; sb = 0;
            break;
    }

    *out_a = sa;
    *out_b = sb;
}

/**
 * @brief 开环直驱: 直接给两轮 PWM (不走平衡环)
 * @note  **只在平衡没开 (车没起立) 时用**, 方便单独调电机/编码器
 *        (跟 UI 编码器调试页 ui_encoder.c 行为一致):
 *        - 前进/后退: 两轮同向
 *        - 左转/右转: 两轮反向 (原地转向)
 *        档位取自 motor_spd_levels[], 与 ui_encoder 的调速档位同源。
 *        平衡开着的时候方向键走速度环, 不会走到这里。
 */
static void balance_apply_direct_move(void)
{
    int8_t sa = 0;
    int8_t sb = 0;

    balance_move_wheels(s_move_dir, s_move_level, &sa, &sb);

    s_data.motor_a = sa;
    s_data.motor_b = sb;
    motor_set_speed_both(sa, sb);
}

/**
 * @brief 配平采样: 控制任务里连续采 CALIB_SAMPLES 个 pitch + roll 取平均
 * @note  采样的是**未扣零点**的 pitch (s_pitch_corr) 和 roll (s_roll_corr),
 *        保证两个通道对称: 原始值 → 存储为零点 → 下次显示时减去零点。
 */
static void balance_calib_step(void)
{
    if (!s_calib_active) return;

    s_calib_sum_p += s_pitch_corr;
    s_calib_sum_r += s_roll_corr;
    s_calib_count++;

    if (s_calib_count < CALIB_SAMPLES) return;

    /* 采样完成: 取平均作为新的配平零点 */
    s_pitch_zero = s_calib_sum_p / (float)s_calib_count;
    s_roll_zero  = s_calib_sum_r / (float)s_calib_count;
    s_calib_active = false;

    /* 立刻生效 (内存里的零点), 再落盘 */
    balance_save_zero();
    /* 横滚环从新零点重新起步, 否则残留偏置会让车身继续被顶歪 */
    roll_comp_reset();

    ESP_LOGI(TAG, "配平完成: pitch=%.2f° roll=%.2f° (采样 %d 个点), 已落盘",
             (double)s_pitch_zero, (double)s_roll_zero, s_calib_count);
}

/**
 * @brief 控制任务: 固定周期跑串级控制
 */
static void balance_task(void *arg)
{
    (void)arg;
    const TickType_t period = pdMS_TO_TICKS(CONTROL_PERIOD_MS);

    /* ⚠ 用 vTaskDelayUntil 而不是 vTaskDelay
     *   vTaskDelay(10ms) 的语义是"**至少**等 10ms", 实际周期 =
     *   10ms + 本次执行耗时。
     *
     *   vTaskDelayUntil 从**上次唤醒时刻**起算, 执行耗时自动扣掉,
     *   周期严格稳定在 10ms。同时下面用实测 dt 喂给 PID,
     *   万一真被长时间抢占, 积分和导数也知道真实间隔, 不会静默算错。 */
    TickType_t last_wake = xTaskGetTickCount();
    TickType_t prev_wake = last_wake;
    const TickType_t min_period = 2;   /* 实测 dt 的下限 (tick), 防除零 */

    for (;;) {
        vTaskDelayUntil(&last_wake, period);

        /* --- 实测本周期真实间隔 (tick → 秒) --- */
        TickType_t now = xTaskGetTickCount();
        TickType_t gap = now - prev_wake;
        prev_wake = now;
        if (gap < min_period) gap = min_period;
        float dt = (float)gap / (float)configTICK_RATE_HZ;
        /* 夹上限: 被长时间抢占 (比如网页请求/Flash 写入) 后,
         * 不该把那一大段空档当成一个巨大的积分/微分区间 */
        if (dt > 0.1f) dt = 0.1f;

        /* 1) 采样 (只写 s_data 的输入段, 不需要加锁: 只有本任务写输入) */
        s_roll_fresh = false;
        balance_read_sensors(dt);

        /* 1.5) 配平采样 (只记录 pitch, 不碰电机) */
        balance_calib_step();

        balance_state_machine(dt);

        /* 2.6) 横滚闭环: 只在平衡起立时生效, 用左右腿长差把车身横滚拉回 0 */
        static uint32_t last_pose;
        uint32_t pose = servo_get_change_seq();
        int left = servo_get_angle(SERVO_1), right = servo_get_angle(SERVO_2);
        bool level = s_enabled && s_state == BAL_STATE_BALANCING && !s_calib_active &&
                     s_roll_fresh && pose == last_pose && left == right;
        float margin = fminf(left - SERVO_LIMIT_MIN, SERVO_LIMIT_MAX - left);
        roll_comp_set_motion(margin, fabsf(s_tgt_diff) >= 1.f || fabsf(s_data.gyro) >= 45.f);
        s_terrain = level ? terrain_weight(s_terrain, servo_get_roll_angle(),
                                           s_left_pwm - s_right_pwm, dt) : 0.f;
        last_pose = pose;
        roll_comp_set_enable(level);
        {
            roll_comp_output_t roll_out;
            roll_comp_calculate(dt, servo_get_roll_angle(), &roll_out);
            servo_set_roll_trim(terrain_pwm_delta(roll_out.left_comp),
                                terrain_pwm_delta(roll_out.right_comp));
        }

        /* 2.5) 陀螺零偏慢漂跟随的开关
         * ⚠ 只有**不在平衡状态**时才允许跟随:
         *   车站着顶的时候 (BAL_STATE_BALANCING) 读数里全是真实角速度,
         *   拿它当零偏 = 把真实运动也吸进零偏里 → D 项阻尼失准 → 越晃越歪。
         *   平时 (没起立 / 摔倒 / 未启用) 车是静止的, 这时候让零偏慢慢
         *   跟着当前读数走, 就能抵消温度漂。
         *
         * mpu9250_set_bias_tracking() 内部只在状态**变化**时动作,
         * 所以每个周期调它没有开销。 */
        mpu9250_set_bias_tracking(s_state != BAL_STATE_BALANCING);

        /* 3) 运算 + 输出 */
        if (s_enabled) {
            balance_control_step(dt);
        } else if (s_move_dir != BAL_MOVE_STOP) {
            /* 平衡没开 (车没起立): 方向键走开环直驱, 方便单独调电机/编码器 */
            balance_apply_direct_move();
            s_data.target_pitch = 0.0f;
            s_data.bal_out      = 0.0f;
            s_data.yaw_out      = 0.0f;
        } else {
            /* 未启用: 只刹车, PID 不动 (enable 时会 reset) */
            s_data.target_pitch = 0.0f;
            s_data.bal_out      = 0.0f;
            s_data.yaw_out      = 0.0f;
            s_data.motor_a      = 0;
            s_data.motor_b      = 0;
            motor_brake_all();
        }

        /* 3.5) 磁力计: 只观察, 不参与姿态解算
         * ⚠ 必须放在**电机输出写完之后**:
         *   磁力计的 I2C 事务要 0.3~1ms, 如果夹在"读传感器"和"写电机"
         *   之间, 就等于给平衡内环加了一段**可变延迟**。
         *   放在输出之后: 环路延迟不受影响; 本周期多花的时间由
         *   vTaskDelayUntil 自动吸收 (实测 dt 仍稳定 10.0ms)。 */
        mpu9250_update_mag();

        /* 4) 一次性发布整帧快照, 避免外部读到撕裂的数据 */
        s_data.state = s_state;
        s_data.dt    = dt;
        taskENTER_CRITICAL(&s_data_mux);
        s_data_pub = s_data;
        taskEXIT_CRITICAL(&s_data_mux);

        /* --- 调试跟踪: 采一条样存进环形缓冲 (不碰串口) --- */
        static TickType_t s_trace_tick = 0;
        static bool s_trace_attempt_active = false;
        TickType_t now_t = xTaskGetTickCount();
        if (now_t - s_trace_tick >= pdMS_TO_TICKS(BAL_TRACE_PERIOD_MS)) {
            s_trace_tick = now_t;

            /* 不管当前是什么状态都存, 这样"起立前"也能看到 */
            trace_sample_t ts;
            ts.t       = (float)esp_timer_get_time() / 1000000.0f;
            ts.pitch   = s_data.pitch;
            ts.roll    = s_data.roll;  /* 横滚角 */
            ts.gyro    = s_data.gyro;
            ts.out     = s_data.bal_out;
            ts.tgt     = s_data.target_pitch;
            ts.spd     = s_data.speed;
            ts.yaw     = s_data.yaw_out;
            ts.pos     = s_data.position_cm;
            ts.pos_err = s_pos_target_cm - s_data.position_cm;
            ts.pos_out = s_data.pos_out;
            ts.pos_vel = odom_get_velocity_cmps();
            /* kd 记录当前生效的角速度阻尼系数 (运行时来自参数表 lqr_kd) */
            ts.kd      = param_get_float(PARAM_LQR_KD);
            ts.dt      = dt * 1000.0f;
            ts.tavg    = s_tgt_avg;
            ts.tdiff   = s_tgt_diff;
            ts.diff    = s_diff_fwd;
            ts.st      = (int8_t)s_state;
            ts.leg_left_cmd = s_left_pwm;
            ts.leg_right_cmd = s_right_pwm;
            ts.pitch_raw = s_data.pitch_raw;
            ts.trim_comp = s_data.trim_comp;
            trace_push(&ts);
        }

        /* 起立门控期间取消、摔倒或正常停机都保存最近一次试验。 */
        bool active = s_state == BAL_STATE_STANDBY || s_state == BAL_STATE_BALANCING;
        if (s_trace_attempt_active && !active) trace_request_dump();
        s_trace_attempt_active = active;
    }
}

/* ================= 对外 API ================= */

esp_err_t balance_init(void)
{
    /* 各控制环初始化: 读 param 表的增益 + 清积分。
     * 位置环用里程计 (user/odom/) 的位移与速度做反馈。 */
    speed_pid_init();
    steer_pid_init();
    lqr_pos_integral_reset();
    /* 0.47 实测: 左轮编码器读数为 0, 位置/速度只有真实值约一半; 位置积分在低速时
     * 累积到 2.5~3°, 速度一起来又按 0.3s 泄放, 相位滞后于回位需求 → 关掉积分待验证 */
    lqr_pos_integral_set_enable(false);
    odom_init();
    s_lpf_primed = false;

    trim_load();

    /* 配平零点 (跟配平表分开存, 不受 trim 表的存/取影响) */
    balance_load_zero();

    s_state      = BAL_STATE_IDLE;
    s_enabled    = false;
    s_arm_hold_ms = 0.0f;
    s_mpu_ready  = mpu9250_is_ready();
    s_move_dir   = BAL_MOVE_STOP;
    s_move_level = 0;
    s_out_ramp   = BAL_RAMP_START_PCT;

    /* 轮速统计的初始快照: 第一个周期只当基准, 不算速度。
     * (否则会拿"从 0 开始"的计数差算出一个假的巨大转速) */
    s_enc_last_cnt[0] = encoder_get_count(ENCODER_1);
    s_enc_last_cnt[1] = encoder_get_count(ENCODER_2);
    balance_rpm_window_reset(&s_rpm_win, esp_timer_get_time());
    s_rpm_raw[0]      = 0.0f;
    s_rpm_raw[1]      = 0.0f;
    s_speed_fwd       = 0.0f;
    s_diff_fwd        = 0.0f;
    s_tgt_avg         = 0.0f;
    s_tgt_diff        = 0.0f;

    if (!s_mpu_ready) {
        ESP_LOGW(TAG, "MPU9250 不可用, 平衡控制无法工作 (请先接好 IMU)");
    }

    /* 启动日志: 让人一眼看出当前是什么配置 */
    const trim_t *t = trim_get();
    if (trim_is_usable(2)) {
        ESP_LOGI(TAG, "配平表: %u 个点, 俯仰角跨度 %.2f°, 补偿生效",
                 t->count, (double)trim_pitch_span());
    } else {
        ESP_LOGW(TAG, "没有配平表 —— 腿改变角度时车会往一个方向偏。"
                      "请在网页「配平标定」面板里标几个点");
    }

    if (xTaskGetHandle("bal") != NULL) {
        return ESP_OK;    /* 已经起过了 */
    }

    /* 跟踪组件要在控制任务启动**之前**初始化 (它有自己的输出任务) */
    trace_init();

    /* 任务栈放大: 平衡控制有大量浮点运算。
     * 优先级 7: 必须高于网络/上报任务 (OneNet 上报 5/4, MQTT 客户端 5),
     *   否则控制周期抖动 → 阻尼相位失配。
     * 绑到 core 1: IDF WiFi 任务 (优先级 23) 与 lwIP tcpip 任务 (优先级 18)
     *   留在 core 0, 避免抢占控制任务 (lwIP 绑 core 0 见
     *   sdkconfig 的 CONFIG_LWIP_TCPIP_TASK_AFFINITY_CPU0)。 */
    BaseType_t ret = xTaskCreatePinnedToCore(balance_task, "bal", 8192, NULL, 7, NULL, 1);
    if (ret != pdPASS) {
        ESP_LOGE(TAG, "控制任务创建失败");
        return ESP_FAIL;
    }

    ESP_LOGI(TAG, "控制任务已启动 (周期 %dms, MPU9250 %s, BAL_MOTOR_SIGN=%.0f, GYRO_PITCH_SIGN=%.0f)",
             CONTROL_PERIOD_MS,
             s_mpu_ready ? "就绪" : "未就绪",
             (double)BAL_MOTOR_SIGN,
             (double)GYRO_PITCH_SIGN);
    return ESP_OK;
}

esp_err_t balance_set_enable(bool on)
{
    if (on) {
        /* 启动前必须确认车是扶正的, 否则一启动就是摔倒状态。
         * 读已发布的快照, 不要直接读 s_data (那是控制任务的工作区)。 */
        float pitch = 0.0f;
        taskENTER_CRITICAL(&s_data_mux);
        pitch = s_data_pub.pitch;
        taskEXIT_CRITICAL(&s_data_mux);

        if (s_mpu_ready && balance_check_fallen(pitch)) {
            ESP_LOGW(TAG, "当前倾角 %.1f° 超过限幅, 拒绝启动 (请先把车扶正)",
                     (double)pitch);
            s_state = BAL_STATE_IDLE;
            return ESP_ERR_INVALID_STATE;
        }
        balance_reset_pid();
        odom_reset();                 /* 位置基准重设: 当前位置 = 原点 */
        s_pos_target_cm = 0.0f;
        balance_arm_reset();          /* 门控从零开始计时 */
        s_state   = BAL_STATE_STANDBY;
        s_enabled = true;
        servo_set_balance_mode(true);  // 启用 Roll 补偿
        s_out_ramp = BAL_RAMP_START_PCT;   /* 起立软启动: 输出限幅从缓开始 */

        ESP_LOGI(TAG, "平衡控制已启动, 等待连续稳定 %.0fms 后输出 "
                      "(需 |pitch|<%.0f° 且 |角速度|<%.0f°/s)",
                 (double)param_get_float(PARAM_ARM_TIME),
                 (double)param_get_float(PARAM_ARM_PITCH),
                 (double)param_get_float(PARAM_ARM_RATE));
    } else {
        s_enabled = false;
        servo_set_balance_mode(false);  // 停用 Roll 补偿
        s_state   = BAL_STATE_IDLE;
        balance_arm_reset();
        balance_clear_move();        /* 直驱也要停 */
        motor_brake_all();
        servo_hold_pose();
        /* 舵机保持当前角度不动 (退出平衡不回中, 避免腿突然弹开) */
        ESP_LOGI(TAG, "平衡控制已停止, 电机刹车, 舵机保持当前角度");
    }
    return ESP_OK;
}

bool balance_is_enabled(void)
{
    return s_enabled;
}

esp_err_t balance_emergency_stop(void)
{
    s_enabled = false;
    servo_set_balance_mode(false);  // 停用 Roll 补偿
    s_state   = BAL_STATE_IDLE;
    balance_arm_reset();
    balance_reset_pid();       /* 清积分, 避免下次启动猛冲 */
    balance_clear_move();      /* 直驱指令也要清掉 */
    motor_brake_all();
    servo_hold_pose();
    return ESP_OK;
}

esp_err_t balance_get_data(bal_data_t *out)
{
    if (out == NULL) return ESP_ERR_INVALID_ARG;
    taskENTER_CRITICAL(&s_data_mux);
    *out = s_data_pub;
    taskEXIT_CRITICAL(&s_data_mux);
    return ESP_OK;
}

bal_state_t balance_get_state(void)
{
    return s_state;
}
esp_err_t balance_set_move(bal_move_t dir, int8_t level_pct)
{
    if (dir == BAL_MOVE_STOP) {
        balance_clear_move();
        return ESP_OK;
    }

    /* 档位吸附到 motor_spd_levels[] (20/40/60/80), 与 UI 编码器页同源 */
    int8_t lvl = motor_spd_level_snap(level_pct);
    if (lvl <= 0) {
        balance_clear_move();
        return ESP_OK;
    }

    /* 速度积分由控制周期与斜坡切换同步复位。 */
    if (s_move_dir != dir || s_move_level != lvl) {
        steer_pid_reset();
    }

    s_move_dir   = dir;
    s_move_level = lvl;

    /* 目标轮速 (前进为正, rpm) —— 真正的目标由控制任务按斜坡逼近 */
    float tgt_avg = 0.0f;
    float tgt_diff = 0.0f;
    balance_move_targets(dir, lvl, &tgt_avg, &tgt_diff);

    ESP_LOGI(TAG, "遥控指令: 方向=%d, 档位=%d%% → 目标轮速 平均 %.1f rpm / 差 %.1f rpm "
                  "(走速度环, 平衡环不撒手)",
             (int)dir, lvl, (double)tgt_avg, (double)tgt_diff);
    return ESP_OK;
}

void balance_clear_move(void)
{
    if (s_move_dir == BAL_MOVE_STOP) return;

    s_move_dir   = BAL_MOVE_STOP;
    s_move_level = 0;

    steer_pid_reset();

    /* 平衡没开就直接刹车; 开了则交给平衡环接管 */
    if (!s_enabled) motor_brake_all();

    ESP_LOGI(TAG, "遥控指令结束, 目标轮速归零, 平衡环接管");
}

esp_err_t balance_calibrate(void)
{
    if (!s_mpu_ready) {
        ESP_LOGE(TAG, "配平失败: MPU9250 不可用");
        return ESP_ERR_INVALID_STATE;
    }

    /* 只启动采样, 由控制任务连续采 0.5s 取平均。
     * 这里**不碰电机、不动平衡状态** —— 配平只是记录 pitch + roll。 */
    s_calib_count  = 0;
    s_calib_sum_p  = 0.0f;
    s_calib_sum_r  = 0.0f;
    s_calib_active = true;

    /* 采样前先把横滚偏置清掉: 零点必须是"腿在中位时的车身姿态",
     * 带着偏置采出来的零点等于把当前的歪斜当成水平 */
    roll_comp_reset();
    servo_set_roll_trim(0, 0);

    ESP_LOGI(TAG, "配平开始: 采样 %d 个 pitch/roll 点取平均 (不驱动电机)", CALIB_SAMPLES);
    return ESP_OK;
}

float balance_get_pitch_zero(void)
{
    return s_pitch_zero;
}

esp_err_t balance_record_trim_point(void)
{
    if (!s_mpu_ready) {
        ESP_LOGE(TAG, "记录配平点失败: MPU9250 不可用");
        return ESP_ERR_INVALID_STATE;
    }

    /* 取舵机角和**原始** pitch。
     * ⚠ 必须用 pitch_raw (修正链之前的原始值):
     *   修正链 = 原始 pitch − 配平表补偿 − 配平零点,
     *   表里再存修正后的 pitch 就会跟修正链重复扣一次。
     *   读 s_data_pub (发布的快照) 而不是 s_data (控制任务的工作区),
     *   避免跟控制任务抢数据。 */
    bal_data_t d;
    if (balance_get_data(&d) != ESP_OK) {
        return ESP_FAIL;
    }

    float phi   = (float)servo_get_angle(SERVO_1);   /* 两路舵机逻辑角始终相同 */
    float pitch = d.pitch_raw;

    esp_err_t ret = trim_set_point(phi, pitch);
    if (ret != ESP_OK) {
        /* 错误码透出来: 表已满 (ESP_ERR_NO_MEM) / pitch 超范围 (ESP_ERR_INVALID_ARG) */
        ESP_LOGE(TAG, "记录配平点失败: 舵机角 %.0f°, 原始 pitch %.2f° (%s)",
                 (double)phi, (double)pitch, esp_err_to_name(ret));
        return ret;
    }

    const trim_t *t = trim_get();
    ESP_LOGI(TAG, "配平表已记录: 舵机角 %.0f° → 原始 pitch %.2f°, 表内共 %u 个点",
             (double)phi, (double)pitch, (unsigned)t->count);
    /* 顺便打印跨度: 用户可以据此判断曲线是不是有内容
     * (换腿高时俯仰角应该差好几度; 跨度接近 0 说明每次都扶成了同一个姿态) */
    ESP_LOGI(TAG, "配平表俯仰角跨度: %.2f° (参考角 servo_c = %.0f°)",
             (double)trim_pitch_span(),
             (double)param_get_float(PARAM_SERVO_CENTER));
    return ESP_OK;
}

int balance_get_trim_json(char *buf, uint32_t len)
{
    if (buf == NULL || len == 0) return 0;

    const trim_t *t = trim_get();
    float ref = param_get_float(PARAM_SERVO_CENTER);   /* 配平表参考角 */
    float pz  = balance_get_pitch_zero();               /* 配平零点 */

    /* 当前原始 pitch (修正链之前的那个)。表里存的就是它, 而遥测上报的
     * pitch 是修正后的 (扣了配平表补偿和配平零点)。 */
    bal_data_t d;
    float rp = 0.0f;
    if (balance_get_data(&d) == ESP_OK) rp = d.pitch_raw;

    int n = snprintf(buf, len, "{\"n\":%u,\"ref\":%.1f,\"pz\":%.2f,\"rp\":%.2f,\"pts\":[",
                     (unsigned)t->count, (double)ref, (double)pz, (double)rp);
    if (n < 0 || (uint32_t)n >= len) return 0;

    for (uint8_t i = 0; i < t->count; i++) {
        int w = snprintf(buf + n, len - n, "%s[%.0f,%.2f]",
                         i ? "," : "",
                         (double)t->pts[i].servo_deg,
                         (double)t->pts[i].pitch_deg);
        if (w < 0 || (uint32_t)(n + w) >= len) return 0;
        n += w;
    }

    int w = snprintf(buf + n, len - n, "]}");
    if (w < 0 || (uint32_t)(n + w) >= len) return 0;
    return n + w;
}
