"""K230 板卡配置档（board profiles）。

重要：仓库与规则文件（.workbuddy-ai/rules/peripheral-config.md 第 7 节）只规定了
ESP32 侧 UART1 = GPIO38(TX) / GPIO47(RX)、115200 8N1；**K230 侧用哪两个引脚、屏幕驱动型号、
摄像头接口没有任何资料确认**。因此默认档的 tx_pin / rx_pin 一律为 None：
未填引脚时 main.py 不初始化 UART（uart="no-pins"），只在 IDE 终端运行，避免误占未知引脚。
拿到实板后，在 park_config.json 的 board_overrides 里填引脚与显示参数即可，无需改代码。
"""

PROFILES = {
    "generic-canmv-k230": {
        "note": "通用占位档：UART 引脚/显示驱动/摄像头分辨率全部需按实板核实",
        "verified": False,
        "uart": {
            "id": "UART1",
            "baudrate": 115200,
            "tx_pin": None,
            "rx_pin": None,
            "tx_func": "UART1_TXD",
            "rx_func": "UART1_RXD",
            "bits": 8,
            "parity": "N",
            "stop": 1,
        },
        "sensor": {"width": 640, "height": 480},
        "framesize": {"width": 640, "height": 480},
        "display": {"driver": "ST7701", "width": 800, "height": 480, "to_ide": True},
    },
}


def _merge(base, override):
    out = {}
    for k in base.keys():
        out[k] = base[k]
    if isinstance(override, dict):
        for k in override.keys():
            if k in out and isinstance(out[k], dict) and isinstance(override[k], dict):
                out[k] = _merge(out[k], override[k])
            else:
                out[k] = override[k]
    return out


def list_profiles():
    return list(PROFILES.keys())


def get_profile(name, overrides=None):
    """返回合并后的配置档副本；未知档名抛 ValueError。"""
    if name not in PROFILES:
        raise ValueError("unknown board profile: %s (known: %s)" % (name, ",".join(PROFILES.keys())))
    base = PROFILES[name]
    prof = {
        "name": name,
        "note": base.get("note", ""),
        "verified": base.get("verified", False),
        "uart": dict(base["uart"]),
        "sensor": dict(base["sensor"]),
        "framesize": dict(base["framesize"]),
        "display": dict(base["display"]),
    }
    if isinstance(overrides, dict):
        for key in ("uart", "sensor", "framesize", "display"):
            if isinstance(overrides.get(key), dict):
                prof[key] = _merge(prof[key], overrides[key])
    return prof
