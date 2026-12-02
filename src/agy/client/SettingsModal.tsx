/**
 * ⚙️ settings dialog: the user-facing `GitPanelConfig` fields, persisted to
 * `${PLUGIN_DATA}/state.json` through `app_save_state`.
 *
 * `diffViewMode` in the design maps onto the upstream config key
 * `defaultDiffView`. Picking an agy model sets the fixed route
 * `suggestProvider: 'agy'` + `suggestModel: <id>`; "default" clears both so the
 * agy CLI's own default model applies.
 */
import { useEffect, useRef, useState, type JSX } from 'react'
import type { ModelEntry } from './rpc-bridge.js'

/** UTF-8 budget of a custom suggest prompt (upstream SUGGEST_PROMPT_MAX_BYTES). */
const SUGGEST_PROMPT_MAX_BYTES = 16 * 1024
const AGY_PROVIDER = 'agy'

export interface SettingsValues {
  defaultDiffView: 'unified' | 'split'
  graphStyle: 'parallel' | 'compact'
  fontDelta: -1 | 0 | 1
  allowFileEdit: boolean
  followSessionCheckout: boolean
  filesFollowRepo: boolean
  suggestLanguage: 'auto' | 'zh' | 'en'
  suggestModel: string
  suggestPrompt: string
}

export function settingsFromConfig(config: Readonly<Record<string, unknown>>): SettingsValues {
  const fixed = config.suggestProvider === AGY_PROVIDER && typeof config.suggestModel === 'string' ? config.suggestModel : ''
  return {
    defaultDiffView: config.defaultDiffView === 'split' ? 'split' : 'unified',
    graphStyle: config.graphStyle === 'compact' ? 'compact' : 'parallel',
    fontDelta: config.fontDelta === -1 || config.fontDelta === 1 ? config.fontDelta : 0,
    allowFileEdit: config.allowFileEdit !== false,
    followSessionCheckout: config.followSessionCheckout !== false,
    filesFollowRepo: config.filesFollowRepo === true,
    suggestLanguage: config.suggestLanguage === 'zh' || config.suggestLanguage === 'en' ? config.suggestLanguage : 'auto',
    suggestModel: fixed,
    suggestPrompt: typeof config.suggestPrompt === 'string' ? config.suggestPrompt : '',
  }
}

/** The config patch a saved form writes. */
export function settingsToPatch(values: SettingsValues): Record<string, unknown> {
  return {
    defaultDiffView: values.defaultDiffView,
    graphStyle: values.graphStyle,
    fontDelta: values.fontDelta,
    allowFileEdit: values.allowFileEdit,
    followSessionCheckout: values.followSessionCheckout,
    filesFollowRepo: values.filesFollowRepo,
    suggestLanguage: values.suggestLanguage,
    suggestProvider: values.suggestModel === '' ? '' : AGY_PROVIDER,
    suggestModel: values.suggestModel,
    suggestPrompt: values.suggestPrompt,
  }
}

interface Labels {
  title: string; diffView: string; unified: string; split: string; graphStyle: string; parallel: string; compact: string
  fontDelta: string; smaller: string; normal: string; larger: string; allowFileEdit: string; followSession: string
  filesFollowRepo: string; suggestLanguage: string; auto: string; suggestModel: string; defaultModel: string
  loadingModels: string; agyMissing: string; suggestPrompt: string; promptHint: string; promptTooLong: string
  save: string; cancel: string; saving: string; saveFailed: string
}

const ZH: Labels = {
  title: 'Git Panel 设置', diffView: '差异默认视图', unified: '统一视图', split: '并排视图', graphStyle: '提交图样式',
  parallel: '平行线', compact: '紧凑', fontDelta: '面板字号', smaller: '较小', normal: '默认', larger: '较大',
  allowFileEdit: '允许在文件浏览中编辑配置与文档文件', followSession: '自动跟随会话工作区 / worktree',
  filesFollowRepo: '文件浏览跟随 Git 仓库切换', suggestLanguage: 'AI 提交信息语言', auto: '自动',
  suggestModel: 'AI 提交信息模型（本地 agy CLI）', defaultModel: '默认（agy 默认模型）', loadingModels: '正在读取模型…',
  agyMissing: '未检测到 agy CLI，AI 生成将降级为发送到当前对话', suggestPrompt: 'AI 提交信息自定义写作规范',
  promptHint: '留空使用默认规范；最多 16 KiB', promptTooLong: '自定义规范超过 16 KiB', save: '保存', cancel: '取消',
  saving: '保存中…', saveFailed: '保存失败，请重试',
}

const EN: Labels = {
  title: 'Git Panel settings', diffView: 'Default diff view', unified: 'Unified', split: 'Side by side', graphStyle: 'Commit graph style',
  parallel: 'Parallel', compact: 'Compact', fontDelta: 'Panel font size', smaller: 'Smaller', normal: 'Default', larger: 'Larger',
  allowFileEdit: 'Allow editing config & document files in the file browser', followSession: 'Follow the session workspace / worktree',
  filesFollowRepo: 'File browser follows repository switches', suggestLanguage: 'AI commit message language', auto: 'Auto',
  suggestModel: 'AI commit message model (local agy CLI)', defaultModel: 'Default (agy default model)', loadingModels: 'Loading models…',
  agyMissing: 'agy CLI not found; AI suggestions fall back to sending the prompt to the conversation', suggestPrompt: 'Custom commit message rules',
  promptHint: 'Leave empty for the built-in rules; up to 16 KiB', promptTooLong: 'Custom rules exceed 16 KiB', save: 'Save', cancel: 'Cancel',
  saving: 'Saving…', saveFailed: 'Save failed, please retry',
}

export interface SettingsModalProps {
  readonly open: boolean
  readonly locale: string
  readonly config: Readonly<Record<string, unknown>>
  loadModels(): Promise<{ readonly agyCliAvailable: boolean; readonly models: readonly ModelEntry[] }>
  onSave(patch: Record<string, unknown>): Promise<boolean>
  onClose(): void
}

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length
}

export function SettingsModal(props: SettingsModalProps): JSX.Element | null {
  const labels = props.locale === 'zh' ? ZH : EN
  const [values, setValues] = useState<SettingsValues>(() => settingsFromConfig(props.config))
  const [models, setModels] = useState<readonly ModelEntry[] | null>(null)
  const [agyAvailable, setAgyAvailable] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const { open, loadModels } = props

  useEffect(() => {
    if (!open) return
    setValues(settingsFromConfig(props.config))
    setError('')
    let alive = true
    setModels(null)
    loadModels().then((res) => {
      if (!alive) return
      setAgyAvailable(res.agyCliAvailable)
      setModels(res.models)
    }, () => { if (alive) setModels([]) })
    dialogRef.current?.focus()
    return () => { alive = false }
    // Re-seed only when the dialog opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  if (!open) return null

  const set = <K extends keyof SettingsValues>(key: K, value: SettingsValues[K]): void => {
    setValues((prev) => ({ ...prev, [key]: value }))
  }
  const promptTooLong = utf8Bytes(values.suggestPrompt) > SUGGEST_PROMPT_MAX_BYTES

  const save = async (): Promise<void> => {
    if (promptTooLong || saving) return
    setSaving(true)
    setError('')
    const ok = await props.onSave(settingsToPatch(values)).catch(() => false)
    setSaving(false)
    if (ok) props.onClose()
    else setError(labels.saveFailed)
  }

  const modelOptions = models ?? []
  const knownModel = values.suggestModel === '' || modelOptions.some((m) => m.id === values.suggestModel)

  return (
    <div className="agy-modal__backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) props.onClose() }}>
      <div
        ref={dialogRef}
        className="agy-modal"
        role="dialog"
        aria-modal="true"
        aria-label={labels.title}
        tabIndex={-1}
        data-testid="agy-settings-modal"
        onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); props.onClose() } }}
      >
        <h2 className="agy-modal__title">{labels.title}</h2>
        <div className="agy-modal__body">
          <label className="agy-field">
            <span>{labels.diffView}</span>
            <select name="defaultDiffView" value={values.defaultDiffView} onChange={(e) => set('defaultDiffView', e.target.value === 'split' ? 'split' : 'unified')}>
              <option value="unified">{labels.unified}</option>
              <option value="split">{labels.split}</option>
            </select>
          </label>
          <label className="agy-field">
            <span>{labels.graphStyle}</span>
            <select name="graphStyle" value={values.graphStyle} onChange={(e) => set('graphStyle', e.target.value === 'compact' ? 'compact' : 'parallel')}>
              <option value="parallel">{labels.parallel}</option>
              <option value="compact">{labels.compact}</option>
            </select>
          </label>
          <label className="agy-field">
            <span>{labels.fontDelta}</span>
            <select name="fontDelta" value={String(values.fontDelta)} onChange={(e) => set('fontDelta', e.target.value === '-1' ? -1 : e.target.value === '1' ? 1 : 0)}>
              <option value="-1">{labels.smaller}</option>
              <option value="0">{labels.normal}</option>
              <option value="1">{labels.larger}</option>
            </select>
          </label>
          <label className="agy-field agy-field--check">
            <input type="checkbox" name="allowFileEdit" checked={values.allowFileEdit} onChange={(e) => set('allowFileEdit', e.target.checked)} />
            <span>{labels.allowFileEdit}</span>
          </label>
          <label className="agy-field agy-field--check">
            <input type="checkbox" name="followSessionCheckout" checked={values.followSessionCheckout} onChange={(e) => set('followSessionCheckout', e.target.checked)} />
            <span>{labels.followSession}</span>
          </label>
          <label className="agy-field agy-field--check">
            <input type="checkbox" name="filesFollowRepo" checked={values.filesFollowRepo} onChange={(e) => set('filesFollowRepo', e.target.checked)} />
            <span>{labels.filesFollowRepo}</span>
          </label>
          <label className="agy-field">
            <span>{labels.suggestLanguage}</span>
            <select name="suggestLanguage" value={values.suggestLanguage} onChange={(e) => set('suggestLanguage', e.target.value === 'zh' || e.target.value === 'en' ? e.target.value : 'auto')}>
              <option value="auto">{labels.auto}</option>
              <option value="zh">中文</option>
              <option value="en">English</option>
            </select>
          </label>
          <label className="agy-field">
            <span>{labels.suggestModel}</span>
            <select name="suggestModel" value={values.suggestModel} disabled={models === null} onChange={(e) => set('suggestModel', e.target.value)}>
              <option value="">{models === null ? labels.loadingModels : labels.defaultModel}</option>
              {!knownModel ? <option value={values.suggestModel}>{values.suggestModel}</option> : null}
              {modelOptions.map((m) => <option key={m.id} value={m.id}>{m.name === m.id ? m.id : `${m.name} (${m.id})`}</option>)}
            </select>
          </label>
          {!agyAvailable ? <p className="agy-field__hint">{labels.agyMissing}</p> : null}
          <label className="agy-field agy-field--block">
            <span>{labels.suggestPrompt}</span>
            <textarea name="suggestPrompt" rows={5} value={values.suggestPrompt} placeholder={labels.promptHint} onChange={(e) => set('suggestPrompt', e.target.value)} />
            <span className={`agy-field__hint${promptTooLong ? ' agy-field__hint--error' : ''}`}>{promptTooLong ? labels.promptTooLong : labels.promptHint}</span>
          </label>
          {error !== '' ? <p className="agy-field__hint agy-field__hint--error" role="alert">{error}</p> : null}
        </div>
        <div className="agy-modal__actions">
          <button type="button" className="agy-wsbar__btn" onClick={props.onClose}>{labels.cancel}</button>
          <button type="button" className="agy-wsbar__btn agy-wsbar__btn--primary" disabled={saving || promptTooLong} onClick={() => { void save() }} data-testid="agy-settings-save">
            {saving ? labels.saving : labels.save}
          </button>
        </div>
      </div>
    </div>
  )
}
