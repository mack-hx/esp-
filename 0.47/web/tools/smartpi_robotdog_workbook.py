#!/usr/bin/env python3
"""把智能公元导出的官方离线语音词表填成平衡机器狗交互配置。

用法: python3 smartpi_robotdog_workbook.py <官方导出的模板.xlsx> <输出.xlsx>
只改两个工作表的单元格内容，保留原表头、说明、列宽与样式。
仅生成离线问答与播报词条；串口控制机器狗运动不在未确认协议与固件的范围内。
"""
import copy
import sys

from openpyxl import load_workbook

# (行为名称, 命令词[|分隔], 回复语, 备注)
COMMANDS = [
    ("DogGreet", "打个招呼|跟我打个招呼",
     "汪！你好呀，我是平衡机器狗小星。", "机器狗问候"),
    ("DogIdentity", "你是谁|你叫什么名字|你的名字是什么",
     "我叫小星，是一台平衡轮腿机器狗。", "身份介绍"),
    ("DogAbility", "你能做什么|你有什么本领|你会干什么",
     "我的身体能两轮平衡行走和转向，还能陪你聊天。", "能力介绍"),
    ("DogStatus", "你现在能控制小车吗|你怎么不动",
     "现在还不能。我只接入了离线语音模块，还没有连接机器狗的运动控制板。", "离线边界说明"),
    ("DogBalance", "你是怎么保持平衡的|平衡原理是什么",
     "我会让轮子前后调整重心，像人站稳一样不断修正姿态。", "平衡科普"),
    ("DogPower", "怎么充电|没电了怎么办",
     "请先停止运行并断开电源，再按硬件说明为电池充电。", "充电安全"),
    ("DogSafety", "要注意安全吗|安全提示是什么",
     "运行时请远离转动部件，不要伸手碰到轮子和腿，也不要强行扳动身体。", "安全提示"),
    ("DogPraise", "你真棒|你真可爱",
     "谢谢夸奖，我会继续稳稳地陪着你。", "夸奖回应"),
    ("DogGoodbye", "再见|拜拜|下次见",
     "再见，记得再来找小星玩。", "告别回应"),
]

# 语音词表第 13..20 行 B 列；None 表示保持导出值不动。
VOICE_WORDS = {
    "唤醒词": "你好小星",
    "唤醒回复": "汪，我在，小星随时待命。|你好，我是平衡机器狗小星。|我在，想和小星聊点什么？",
    "免唤醒命令词": None,
    "防误识别词": None,
    "开机播报": "有|平衡机器狗小星启动完成，随时待命。",
    "超时退出回复": "小星先休息了，需要我时再叫小星。",
    "退出命令": "小星休息|先休息吧",
    "退出回复": "好的，小星先休息，再见。",
}

HEADER_ROW = 9
FIRST_DATA_ROW = 10


def main() -> int:
    if len(sys.argv) != 3:
        print(__doc__)
        return 2
    src, dst = sys.argv[1], sys.argv[2]
    wb = load_workbook(src)
    ws = wb["命令词"]
    headers = [ws.cell(HEADER_ROW, c).value for c in range(1, 9)]
    expected = ["行为名称", "触发方式", "串口", "命令词", "发送协议", "接收协议", "回复语", "备注"]
    if headers != expected:
        raise SystemExit(f"unexpected headers: {headers!r}")
    templates = {}
    for c in range(1, 9):
        src_cell = ws.cell(FIRST_DATA_ROW, c)
        templates[c] = (copy.copy(src_cell._style), src_cell.number_format)
    old_last = ws.max_row
    for r in range(FIRST_DATA_ROW, max(old_last, FIRST_DATA_ROW + len(COMMANDS) - 1) + 1):
        for c in range(1, 9):
            cell = ws.cell(r, c)
            style, fmt = templates[c]
            cell._style = copy.copy(style)
            cell.number_format = fmt
            cell.value = None
    for i, (action, words, reply, note) in enumerate(COMMANDS):
        row = FIRST_DATA_ROW + i
        values = [action, "命令词", "", words, "", "", reply, note]
        for c, v in enumerate(values, start=1):
            ws.cell(row, c).value = v

    wv = wb["语音词"]
    for r in range(13, 21):
        key = wv.cell(r, 1).value
        if key not in VOICE_WORDS:
            raise SystemExit(f"unexpected voice row {r}: {key!r}")
        val = VOICE_WORDS[key]
        if val is not None:
            wv.cell(r, 2).value = val
    wb.save(dst)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
