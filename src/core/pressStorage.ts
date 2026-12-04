import { meta } from './workspace'
import type { PressState } from '../domain/press'

export const PRESS_STORAGE_KEY = meta.slug + ':press:v1'

/** 读取印次台账；结构不完整时视为无存档（由调用方回落到空台账）。 */
export function readPressState(): PressState | undefined {
  try {
    const data = JSON.parse(localStorage.getItem(PRESS_STORAGE_KEY) ?? 'null') as PressState | null
    if (!data || data.version !== 1) return undefined
    if (!Array.isArray(data.batches) || !Array.isArray(data.impressions) || !Array.isArray(data.scraps) || !Array.isArray(data.txns)) return undefined
    if (typeof data.seq !== 'number') return undefined
    return data
  } catch {
    return undefined
  }
}

export function writePressState(state: PressState): string {
  try {
    localStorage.setItem(PRESS_STORAGE_KEY, JSON.stringify(state))
    return ''
  } catch {
    return '浏览器无法保存印次台账，请释放存储空间后重试，或先导出 JSON 凭证。'
  }
}
