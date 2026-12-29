#!/usr/bin/env python3
"""把智能公元导出的空白“语音词配置.xlsx”填成智能公园导览配置。

用法: python3 smartpi_park_workbook.py <导出的模板.xlsx> <输出.xlsx>
只改两个工作表的单元格内容，保留原表头、说明、列宽与样式。
"""
import copy
import sys

from openpyxl import load_workbook

# (行为名称, 命令词[|分隔], 回复语, 备注)
COMMANDS = [
    ("ParkIntro", "介绍一下智能公园|介绍一下公园|公园有什么好玩的",
     "欢迎来到智能公园！小星可以为您介绍景点、设施和游园信息。", "公园总览"),
    ("ParkRecommend", "推荐一个景点|给我推荐一个景点|公园哪里最好玩",
     "推荐您先到荷花池赏花，再沿智慧步道散步，最后到亲子草坪休息。", "景点推荐"),
    ("ToLotusPond", "荷花池怎么走|带我去荷花池",
     "请从入口广场沿智慧步道向东步行约五分钟，就能到达荷花池。", "问路导览"),
    ("ServiceCenter", "服务中心在哪里|游客中心在哪里",
     "服务中心在入口广场，可提供咨询、饮水和应急帮助。", "服务设施"),
    ("Restroom", "洗手间在哪里|卫生间在哪里|最近的洗手间在哪里",
     "洗手间在服务中心东侧，沿主路直行约一百米就能到达。", "服务设施"),
    ("OpeningHours", "公园几点开门|公园几点关门|开放时间是什么时候",
     "公园每天早六点开放，晚十点闭园，节假日安排以园区公告为准。", "游园信息"),
    ("SafetyNotice", "播放游园须知|游园需要注意什么|安全注意事项",
     "请沿步道游览，爱护花草，照看好老人和儿童，需要帮助请联系工作人员。", "安全播报"),
    ("WeatherQuery", "今天天气怎么样|今天适合游园吗",
     "小星是离线语音导览，暂时不能查询实时天气，请留意园区电子屏和广播。", "离线边界说明"),
    ("EmergencyHelp", "紧急求助|我需要帮助|呼叫工作人员",
     "如遇紧急情况，请立即联系身边的工作人员，必要时拨打急救电话。", "应急提示"),
]

# 语音词表第 13..20 行 B 列；None 表示保持导出值不动。
VOICE_WORDS = {
    "唤醒词": "你好小星",
    "唤醒回复": "你好，我是智能公园的向导小星。|我在，请问有什么可以帮您？|您好，小星为您服务。",
    "免唤醒命令词": None,
    "防误识别词": None,
    "开机播报": "有|欢迎使用智能公园语音导览",
    "超时退出回复": "小星先休息了，需要导览时请再叫我。",
    "退出命令": "小星休息|退下",
    "退出回复": "好的，小星先休息了，祝您游园愉快。",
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
