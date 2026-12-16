/** 模型列表处理:字段兼容各家命名差异,统一成展示值 */

const CONTEXT_KEYS = ['context_length', 'context_window', 'contextWindow', 'max_context_length']
const OUTPUT_KEYS = [
  'max_output_length', 'max_tokens', 'max_output_tokens',
  'max_completion_tokens', 'max_output', 'output_token_limit',
]

const formatter = new Intl.NumberFormat('zh-CN')
const MISSING = '接口未提供'

function formatTokens(values) {
  const value = values.find(item => typeof item === 'number' && Number.isFinite(item) && item >= 0)
  return value === undefined ? MISSING : `${formatter.format(value)} tokens`
}

const VISION_FLAGS = [
  'vision', 'supports_vision', 'supportsVision',
  'image_input', 'supports_image_input', 'supports_image_in', 'supports_image',
]

function formatVision(model) {
  if (!model) return MISSING
  const flag = VISION_FLAGS.map(key => model[key])
    .concat(model.capabilities?.vision, model.gateway?.capabilities?.vision)
    .find(value => typeof value === 'boolean')
  if (typeof flag === 'boolean') return flag ? '支持图片输入' : '不支持图片输入'

  const modalities = [
    model.input_modalities,
    model.architecture?.input_modalities,
    model.modalities,
    model.modalities?.input,
    model.gateway?.modalities?.input,
    model.gateway?.modalities,
    model.capabilities?.modalities?.input,
    model.capabilities?.modalities,
  ].find(value => Array.isArray(value) && value.length)
  if (!Array.isArray(modalities)) return MISSING
  const image = modalities.some(value => typeof value === 'string' && value.toLowerCase() === 'image')
  return image ? '支持图片输入' : '不支持图片输入'
}

/** @returns {{context: string, output: string, vision: string}} */
export function describe(model) {
  return {
    context: model ? formatTokens(CONTEXT_KEYS.map(key => model[key])) : MISSING,
    output: model ? formatTokens(OUTPUT_KEYS.map(key => model[key])) : MISSING,
    vision: formatVision(model),
  }
}

/** 过滤出带有效 ID 的模型,并保持服务端顺序 */
export function normalizeModels(payload) {
  const list = payload?.data
  if (!Array.isArray(list)) throw new Error('未找到模型数组 data，请查看原始 JSON。')
  const models = list.filter(item => typeof item?.id === 'string' && item.id.trim())
  if (list.length && !models.length) throw new Error('未找到有效的模型 ID，请查看原始 JSON。')
  return models
}