// Reference integration for an STM32Cube HAL project. Adapt the MPU region
// number and timer handle to the application's resource allocation.
#include "stm32h7xx_hal.h"
#include "stm32h723_acquisition_test.hpp"

extern TIM_HandleTypeDef htim6;

void acquisition_test_configure_mpu_region() {
  HAL_MPU_Disable();
  MPU_Region_InitTypeDef region{};
  region.Enable = MPU_REGION_ENABLE;
  region.Number = MPU_REGION_NUMBER7;  // choose a free region in the application
  region.BaseAddress = 0x24040000U;
  region.Size = MPU_REGION_SIZE_64KB;
  region.SubRegionDisable = 0x00U;
  // TEX=1, C=0, B=0 selects normal, non-cacheable memory on Cortex-M7.
  region.TypeExtField = MPU_TEX_LEVEL1;
  region.AccessPermission = MPU_REGION_FULL_ACCESS;
  region.DisableExec = MPU_INSTRUCTION_ACCESS_DISABLE;
  region.IsShareable = MPU_ACCESS_NOT_SHAREABLE;
  region.IsCacheable = MPU_ACCESS_NOT_CACHEABLE;
  region.IsBufferable = MPU_ACCESS_NOT_BUFFERABLE;
  HAL_MPU_ConfigRegion(&region);
  HAL_MPU_Enable(MPU_PRIVILEGED_DEFAULT);
}

void acquisition_test_start() {
  pnx::acquisition_test::init();
  // Configure TIM6 in CubeMX for a 1 kHz Update Event before this call.
  HAL_TIM_Base_Start_IT(&htim6);
}

extern "C" void HAL_TIM_PeriodElapsedCallback(TIM_HandleTypeDef* timer) {
  if (timer->Instance == TIM6) pnx::acquisition_test::sample_1khz_isr();
}
