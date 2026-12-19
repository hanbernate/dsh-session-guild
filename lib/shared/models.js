/**
 * Model selection for a freshly created commission session.
 *
 * A commission may name the exact model the agent must use, so a delegated
 * sub-session can run the same model as the session that delegated it. Two
 * invariants shape this module:
 *
 * - The deployment default model is never changed. A model named on the commission
 *   applies to that one Session; only a host without Agent-level selection
 *   falls back to `sessionController.selectModel`, whose documented side effect
 *   (it saves the new route as the deployment default) is reported in the
 *   publish notes.
 * - Availability is confirmed **before** the requirement is delivered, so a
 *   bad route fails the publish instead of producing a commission that ran on the
 *   wrong model. The catalog comes from `sessionController.modelCatalog()` or,
 *   on hosts without it, from the live `llm` registry (`resolveCallConfig`,
 *   which is the same validation `selectModel` performs).
 *
 * Everything degrades when a service is absent: a deployment that exposes no
 * catalog and no `llm` service is unverified (recorded as a note), and a
 * deployment with no way to select a model at all refuses an explicitly
 * requested selection rather than silently running the default.
 * @module dsh-session-guild/lib/shared/models
 */

import { common } from './common.js'

/** @typedef {import('../../types/domain.js').ModelSelection} ModelSelection */
/** @typedef {import('../../types/host.js').Logger} Logger */
/** @typedef {import('../../types/host.js').SessionControllerService} SessionControllerService */
/** @typedef {import('../../types/host.js').LlmService} LlmService */
/** @typedef {import('../../types/host.js').AgentsService} AgentsService */

/**
 * Normalize one `{ provider, model, reasoningEffort? }` selection.
 * @param {{ provider?: unknown, model?: unknown, reasoningEffort?: unknown } | undefined} fields - raw selection fields.
 * @returns {ModelSelection | undefined}
 */
function normalizeSelection(fields) {
  if (fields === undefined || fields === null) return undefined
  const provider = common.textOf(fields.provider, true)
  const model = common.textOf(fields.model, true)
  if (provider === undefined || model === undefined) return undefined
  const selection = { provider, model }
  const effort = common.textOf(fields.reasoningEffort, true)
  if (effort !== undefined) selection.reasoningEffort = effort
  return selection
}

/**
 * Parse the model arguments of `guild_publish_commission`.
 *
 * `provider` and `model` must be given together; `reasoningEffort` needs both.
 * Rejecting a lone `provider` here is what keeps a typo from silently falling
 * back to the default model.
 * @param {{ provider?: unknown, model?: unknown, reasoningEffort?: unknown, reasoning_effort?: unknown } | undefined} args - tool arguments.
 * @returns {ModelSelection | undefined}
 * @throws {Error} when only one of provider/model, or an effort alone, is given.
 */
function requestedSelection(args) {
  const provider = common.textOf(args?.provider, true)
  const model = common.textOf(args?.model, true)
  // The schema uses camelCase; accept the earlier snake_case spelling so a
  // caller written against the previous schema keeps working.
  const reasoningEffort = common.textOf(args?.reasoningEffort, true) ?? common.textOf(args?.reasoning_effort, true)
  if (provider === undefined && model === undefined) {
    if (reasoningEffort !== undefined) {
      throw new Error('reasoningEffort 需要同时提供 provider 和 model；请两者都提供，或三者都省略以沿用部署默认模型')
    }
    return undefined
  }
  if (provider === undefined || model === undefined) {
    throw new Error('provider 和 model 必须同时提供（要么都提供，要么都不提供）；只提供一部分会静默回退到部署默认模型')
  }
  return normalizeSelection({ provider, model, reasoningEffort })
}

/**
 * The selection as a host `LlmCallConfig`, without request controls.
 * @param {ModelSelection} selection - model selection.
 * @returns {Record<string, unknown>}
 */
function callConfig(selection) {
  return {
    provider: selection.provider,
    model: selection.model,
    ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
  }
}

/**
 * Provider ids a catalog groups, for the error message.
 * @param {object} catalog - model catalog.
 * @returns {string[]}
 */
function providerIds(catalog) {
  const groups = Array.isArray(catalog?.groups) ? catalog.groups : []
  return groups.map(group => group?.id).filter(id => typeof id === 'string' && id !== '')
}

/**
 * Model ids inside one catalog provider group.
 * @param {object} catalog - model catalog.
 * @param {string} provider - provider id.
 * @returns {string[]}
 */
function modelIds(catalog, provider) {
  const groups = Array.isArray(catalog?.groups) ? catalog.groups : []
  const group = groups.find(entry => entry?.id === provider)
  const models = Array.isArray(group?.models) ? group.models : []
  return models.map(model => model?.id).filter(id => typeof id === 'string' && id !== '')
}

/**
 * The catalog's failure text for a provider, when the catalog recorded one.
 * @param {object} catalog - model catalog.
 * @param {string} provider - provider id.
 * @returns {string | undefined}
 */
function failureText(catalog, provider) {
  const failures = Array.isArray(catalog?.failures) ? catalog.failures : []
  const failure = failures.find(entry => entry?.id === provider)
  return typeof failure?.message === 'string' && failure.message !== '' ? failure.message : undefined
}

/**
 * Check one selection against a `ModelCatalog`.
 *
 * `reasoning` is present exactly when the host advertises efforts for that
 * route, so a named effort on a model with no `reasoning` is correctly
 * rejected; an effort outside the advertised list is rejected too.
 * @param {object} catalog - `sessionController.modelCatalog()` value.
 * @param {ModelSelection} selection - requested model selection.
 * @returns {{ state: 'available' | 'unavailable', reason?: string }}
 */
function checkCatalog(catalog, selection) {
  const providers = providerIds(catalog)
  const group = Array.isArray(catalog?.groups)
    ? catalog.groups.find(entry => entry?.id === selection.provider)
    : undefined
  if (group === undefined) {
    // A provider that failed to load has no group; say why when the catalog knows.
    const failure = failureText(catalog, selection.provider)
    return {
      state: 'unavailable',
      reason: failure === undefined
        ? `provider "${selection.provider}" 不在宿主模型目录中；可用 provider：${providers.join(', ') || '（无）'}`
        : `provider "${selection.provider}" 在宿主模型目录中加载失败：${failure}`,
    }
  }
  const models = modelIds(catalog, selection.provider)
  const model = Array.isArray(group.models) ? group.models.find(entry => entry?.id === selection.model) : undefined
  if (model === undefined) {
    return {
      state: 'unavailable',
      reason: `provider "${selection.provider}" 下没有模型 "${selection.model}"；可用模型：${models.join(', ') || '（无）'}`,
    }
  }
  if (selection.reasoningEffort !== undefined) {
    const efforts = Array.isArray(model.reasoning?.efforts) ? model.reasoning.efforts : undefined
    if (efforts === undefined) {
      return {
        state: 'unavailable',
        reason: `模型 "${selection.provider}/${selection.model}" 未声明任何 reasoning effort，无法满足 "reasoningEffort: ${selection.reasoningEffort}"`,
      }
    }
    if (!efforts.some(effort => effort?.id === selection.reasoningEffort)) {
      const ids = efforts.map(effort => effort?.id).filter(id => typeof id === 'string')
      return {
        state: 'unavailable',
        reason: `"${selection.provider}/${selection.model}" 不支持 reasoning effort "${selection.reasoningEffort}"；支持：${ids.join(', ') || '（无）'}`,
      }
    }
  }
  return { state: 'available' }
}

/**
 * @param {{
 *   controller?: SessionControllerService,
 *   llm?: LlmService,
 *   agents?: AgentsService,
 *   logger?: Logger,
 * }} deps
 */
function createModels({ controller, llm, agents, logger }) {
  /**
   * Confirm a selection is currently routable.
   * @param {ModelSelection} selection - model selection.
   * @returns {Promise<{ state: 'available' | 'unavailable' | 'unverified', reason?: string }>}
   */
  async function availability(selection) {
    if (typeof controller?.modelCatalog === 'function') {
      let catalog
      try {
        catalog = await controller.modelCatalog()
      } catch (error) {
        // A catalog that cannot be read is not a verdict; try the LLM registry.
        catalog = undefined
        logger?.warn?.(`session-guild: modelCatalog() 调用失败，回退到 llm 注册表：${String(error)}`)
      }
      if (catalog !== undefined) return checkCatalog(catalog, selection)
    }
    if (typeof llm?.resolveCallConfig === 'function') {
      try {
        // This is exactly the validation `sessionController.selectModel` runs:
        // unknown route or an unsupported effort rejects before provider I/O.
        await llm.resolveCallConfig(callConfig(selection))
        return { state: 'available' }
      } catch (error) {
        return { state: 'unavailable', reason: common.errorText(error) }
      }
    }
    return { state: 'unverified' }
  }

  /**
   * Apply a selection to one Session only, preferring Agent-level selection.
   * @param {string} sessionId - the agent Session.
   * @param {ModelSelection} selection - model selection.
   * @param {string[]} notes - publish notes, appended in place.
   * @returns {Promise<{ scope: 'session' | 'deployment-default' | 'unverified' }>}
   */
  async function apply(sessionId, selection, notes) {
    const label = `${selection.provider}/${selection.model}`
      + (selection.reasoningEffort === undefined ? '' : ` (${selection.reasoningEffort})`)
    const verdict = await availability(selection)
    if (verdict.state === 'unavailable') {
      throw new Error(
        `会话 ${sessionId} 已创建，但请求的模型 ${label} 不可用：`
        + `${verdict.reason}；需求未投递，因此没有委托在错误的模型上运行`,
      )
    }
    if (verdict.state === 'unverified') {
      notes.push(
        `此宿主没有暴露模型目录（或等价 llm 目录），无法在投递前确认 ${label} 是否可用；`
        + '若不可用，commissionSession 的第一个模型步会失败。',
      )
    }

    const agent = agents?.get?.(sessionId)
    if (typeof agent?.model?.select === 'function') {
      try {
        agent.model.select(selection)
        return { scope: verdict.state === 'unverified' ? 'unverified' : 'session' }
      } catch (error) {
        notes.push(`Agent 级模型选择失败：${common.errorText(error)}；将尝试 sessionController.selectModel。`)
      }
    }

    if (typeof controller?.selectModel === 'function') {
      try {
        await controller.selectModel({
          sessionId,
          ...callConfig(selection),
        })
      } catch (error) {
        throw new Error(
          `会话 ${sessionId} 已创建，但无法将其模型设置为 ${label}：`
          + `${common.errorText(error)}；需求未投递`,
        )
      }
      // selectModel validates and then saves the selection as the deployment
      // default. That is a real side effect and the client must know it.
      notes.push(
        `此宿主没有 Agent 级模型选择（agent.model.select），已改用 sessionController.selectModel 设置 ${label}：`
        + '该调用会把新模型同时保存为部署默认模型。',
      )
      return { scope: 'deployment-default' }
    }

    throw new Error(
      `会话 ${sessionId} 已创建，但此宿主既未提供 agent.model.select，也未提供 sessionController.selectModel，`
      + `无法设置请求的模型 ${label}；需求未投递`,
    )
  }

  return { availability, apply }
}

/** Public helpers and constants for this module. */
export const models = Object.freeze({
  requestedSelection,
  checkCatalog,
  createModels,
})
