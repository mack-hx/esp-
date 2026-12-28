/**
 * @file roll_compensator.h
 * @brief 横滚闭环: 用左右腿长差把车身横滚拉回 0
 * @note  输入横滚角, 输出左右舵机角度偏置 (对称, 一收一伸)。
 *        只在平衡起立时生效; 未使能时偏置按斜率退回 0。
 * @author ESP32 机械狗项目
 */

#ifndef ROLL_COMPENSATOR_H
#define ROLL_COMPENSATOR_H

#include <stdint.h>
#include <stdbool.h>

/* 高侧收腿，低侧伸腿。连续响应每增加 4° 单腿指令至少改善 0.4°。 */
#define ROLL_COMP_MAX 15.f
#define ROLL_FAULT_ANGLE 35.f
#define ROLL_DEADZONE .55f
#define ROLL_SLEW_PER_S 8.f
#define ROLL_RELEASE_PER_S 12.f

/** @brief 根据舵机行程限制左右差动，并在快速俯仰或转弯时保持已有偏置。 */
void roll_comp_set_motion(float margin, bool hold);

/** 补偿输出结果 */
typedef struct {
    int8_t left_comp;       /* 左腿舵机角度偏置 (°, 正 = 角度增大 = 收腿) */
    int8_t right_comp;      /* 右腿舵机角度偏置 (°) */
    float  roll_angle;      /* 本周期使用的横滚角 (°, 正 = 右侧高) */
    float  raw_out;         /* 未取整的偏置 (°), 调试用 */
} roll_comp_output_t;

/** @brief 复位内部状态 (积分清零, 偏置归零) */
void roll_comp_init(void);

/** @brief 清掉积分和当前偏置, 下一周期从 0 重新开始 (配平后调用) */
void roll_comp_reset(void);

/** @brief 使能/禁用补偿 */
void roll_comp_set_enable(bool enable);

/** @brief 补偿是否使能 */
bool roll_comp_is_enabled(void);

/**
 * @brief 计算横滚闭环偏置
 * @param dt         控制周期 (s)
 * @param roll_deg   横滚角 (°, 正 = 右侧高; 已扣配平零点)
 * @param[out] output 左右舵机角度偏置
 * @note  未使能 / 角度超限 / 非有限值时, 偏置按 ROLL_RELEASE_PER_S 退回 0
 */
void roll_comp_calculate(float dt, float roll_deg, roll_comp_output_t *output);

#endif // ROLL_COMPENSATOR_H
