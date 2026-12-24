import * as React from "react"
import type {
  OpenArtifactStatusResponse,
  OpenArtifactSummary,
} from "@medical-spatial/contracts"
import {
  CheckCircle2Icon,
  CircleAlertIcon,
  ExternalLinkIcon,
  PlayIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SparklesIcon,
  SquareIcon,
  Trash2Icon,
} from "lucide-react"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  OPEN_ARTIFACT_TYPE_CATALOG,
  controlOpenArtifactDaemon,
  deleteOpenArtifact,
  formatOpenArtifactTypeLabel,
  getOpenArtifactStatus,
  openOpenArtifact,
  updateOpenArtifactConfig,
} from "@/lib/studio-open-artifact-api"
import type { StudioConnectionConfig } from "@/lib/studio-types"
import { openArtifactTypeIcon, type OpenArtifactCardTarget } from "@/components/open-artifact/OpenArtifactCard"
import {
  SettingsCard,
  SettingsRow,
  SettingsScopeBadge,
  SettingsSection,
  SettingsSwitch,
} from "./SettingsLayoutPrimitives"

export interface OpenArtifactSettingsSectionProps {
  readonly connection: StudioConnectionConfig
  readonly fetchImpl?: typeof globalThis.fetch
  readonly onOpenArtifactTarget?: (
    target: OpenArtifactCardTarget,
    embedOrigins: readonly string[],
  ) => void
  readonly onPromptInAgent?: (promptText: string) => void
}

const DAEMON_STATE_META: Record<
  string,
  { readonly label: string; readonly variant: "default" | "secondary" | "outline" | "destructive" }
> = {
  connected: { label: "已连接", variant: "default" },
  connecting: { label: "连接中…", variant: "secondary" },
  stopped: { label: "已停止", variant: "outline" },
  disconnected: { label: "未连接", variant: "outline" },
  disabled: { label: "已关闭", variant: "outline" },
  unavailable: { label: "未检测到运行时", variant: "destructive" },
  error: { label: "连接异常", variant: "destructive" },
}

export function OpenArtifactSettingsSection({
  connection,
  fetchImpl,
  onOpenArtifactTarget,
  onPromptInAgent,
}: OpenArtifactSettingsSectionProps): React.JSX.Element {
  const [status, setStatus] = React.useState<OpenArtifactStatusResponse | null>(null)
  const [loading, setLoading] = React.useState(false)
  const [busyAction, setBusyAction] = React.useState<string | null>(null)
  const [error, setError] = React.useState<string | null>(null)

  const refresh = React.useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const next = await getOpenArtifactStatus(connection, { fetchImpl })
      setStatus(next)
    } catch (err) {
      setError(err instanceof Error ? err.message : "读取 Open Artifacts 状态失败")
    } finally {
      setLoading(false)
    }
  }, [connection, fetchImpl])

  React.useEffect(() => {
    void refresh()
  }, [refresh])

  const runAction = async (
    label: string,
    fn: () => Promise<OpenArtifactStatusResponse>,
  ) => {
    setBusyAction(label)
    setError(null)
    try {
      const next = await fn()
      setStatus(next)
    } catch (err) {
      setError(err instanceof Error ? err.message : `${label}失败`)
    } finally {
      setBusyAction(null)
    }
  }

  const handleOpenItem = async (item: OpenArtifactSummary) => {
    setBusyAction(`open-${item.id}`)
    setError(null)
    try {
      const opened = await openOpenArtifact(connection, item.id, { fetchImpl })
      onOpenArtifactTarget?.(
        {
          artifactId: opened.artifact.id,
          url: opened.artifact.url,
          viewUrl: opened.viewUrl,
          title: opened.artifact.title,
          artifactType: opened.artifact.type,
        },
        opened.embedOrigins,
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : "打开作品失败")
    } finally {
      setBusyAction(null)
    }
  }

  const handleDeleteItem = async (item: OpenArtifactSummary) => {
    setBusyAction(`del-${item.id}`)
    setError(null)
    try {
      await deleteOpenArtifact(connection, item.id, { fetchImpl })
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : "删除作品失败")
    } finally {
      setBusyAction(null)
    }
  }

  const stateMeta =
    DAEMON_STATE_META[status?.daemonState ?? "disconnected"] ??
    DAEMON_STATE_META.disconnected

  return (
    <div className="space-y-7" data-testid="open-artifact-settings-section">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-lg font-semibold tracking-tight">
              Open Artifacts 协作画布
            </h1>
            <SettingsScopeBadge scope="workspace" />
            <Badge variant={stateMeta.variant} className="text-[10.5px]">
              {stateMeta.label}
              {status?.daemonVersion ? ` · v${status.daemonVersion}` : ""}
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">
            参考 ClinMesh Harness 架构接入本机 Open Artifacts 守护进程，让 Studio AI 助手直接把影像切片与定量结果制成可交互编辑、批注回传并多格式导出的演示文稿、表格、文档与数据看板。
          </p>
        </div>

        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={loading || busyAction !== null}
          onClick={() => void refresh()}
        >
          <RefreshCwIcon className={loading ? "mr-1 size-3 animate-spin" : "mr-1 size-3"} />
          刷新状态
        </Button>
      </div>

      {error || status?.daemonError ? (
        <Alert variant="destructive">
          <CircleAlertIcon className="size-4" />
          <AlertDescription className="text-xs">
            {error ?? status?.daemonError}
          </AlertDescription>
        </Alert>
      ) : null}

      <SettingsSection
        title={<h2 className="text-sm font-semibold">守护进程与开关控制</h2>}
        description="共用本机 ~/.agents/open-artifacts 守护进程，Harness 标识为 medical-spatial。"
      >
        <SettingsCard>
          <SettingsRow
            anchor="open-artifact-enable"
            label="启用 Open Artifacts 协作画布"
            description="开启后右侧 AI 助手将自动挂载 6 项 Open Artifacts 工具（Artifact / ArtifactData / ArtifactComments 及路径监禁文件读写），支持 /artifact 指令与双向评论唤醒。"
          >
            <SettingsSwitch
              checked={status?.config.enabled ?? true}
              ariaLabel="启用 Open Artifacts 协作画布"
              testId="settings-switch-oa-enabled"
              onCheckedChange={(checked) =>
                void runAction("切换开关", () =>
                  updateOpenArtifactConfig(connection, { enabled: checked }, { fetchImpl }),
                )
              }
            />
          </SettingsRow>

          <SettingsRow
            label="按需自动拉起本机守护进程"
            description="当 AI 助手调用 Open Artifacts 工具或点击打开作品时，自动复用或拉起本机已注册的 Open Artifacts 运行时。"
          >
            <SettingsSwitch
              checked={status?.config.autoStart ?? true}
              ariaLabel="按需自动拉起本机守护进程"
              onCheckedChange={(checked) =>
                void runAction("更新自动启动", () =>
                  updateOpenArtifactConfig(connection, { autoStart: checked }, { fetchImpl }),
                )
              }
            />
          </SettingsRow>

          <SettingsRow
            label="允许加载远程类型（Remote Types）"
            description="默认关闭，仅加载本机回环源提供的内置产物编辑器。"
          >
            <SettingsSwitch
              checked={status?.config.allowRemoteTypes ?? false}
              ariaLabel="允许加载远程类型"
              onCheckedChange={(checked) =>
                void runAction("更新远程类型策略", () =>
                  updateOpenArtifactConfig(
                    connection,
                    { allowRemoteTypes: checked },
                    { fetchImpl },
                  ),
                )
              }
            />
          </SettingsRow>

          <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <CheckCircle2Icon className="size-3.5 text-emerald-600 dark:text-emerald-400" />
              <span>
                本机运行时：{status?.runtimeAvailable ? "已就绪" : "未检测到"}
              </span>
              {status?.daemonUrl ? (
                <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px]">
                  {status.daemonUrl}
                </code>
              ) : null}
            </div>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={busyAction !== null}
                data-testid="oa-daemon-start-btn"
                onClick={() =>
                  void runAction("启动守护进程", () =>
                    controlOpenArtifactDaemon(connection, "start", { fetchImpl }),
                  )
                }
              >
                <PlayIcon className="mr-1 size-3" />
                启动
              </Button>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={busyAction !== null}
                onClick={() =>
                  void runAction("重启守护进程", () =>
                    controlOpenArtifactDaemon(connection, "restart", { fetchImpl }),
                  )
                }
              >
                <RotateCcwIcon className="mr-1 size-3" />
                重启
              </Button>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={busyAction !== null}
                onClick={() =>
                  void runAction("停止守护进程", () =>
                    controlOpenArtifactDaemon(connection, "stop", { fetchImpl }),
                  )
                }
              >
                <SquareIcon className="mr-1 size-3" />
                停止
              </Button>
            </div>
          </div>
        </SettingsCard>
      </SettingsSection>

      {/* Built-in 9 Artifact Types */}
      <SettingsSection
        title={<h2 className="text-sm font-semibold">9 大富编辑器产物类型</h2>}
        description="在右侧 AI 助手中输入 /artifact <类型> 或直接点击下方卡片快速发起。"
      >
        <div className="grid grid-cols-1 gap-2.5 @xl:grid-cols-2 @3xl:grid-cols-3">
          {OPEN_ARTIFACT_TYPE_CATALOG.map((meta) => {
            const Icon = openArtifactTypeIcon(meta.id)
            return (
              <div
                key={meta.id}
                className="flex flex-col justify-between gap-2 rounded-xl border border-border bg-card p-3"
              >
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="flex size-7 items-center justify-center rounded-md border border-border bg-selected-clay/70 text-warm-clay">
                        <Icon className="size-3.5" />
                      </span>
                      <span className="text-xs font-semibold text-foreground">
                        {meta.zhLabel}
                      </span>
                    </div>
                    <Badge variant="outline" className="font-mono text-[9.5px]">
                      {meta.exportLabel}
                    </Badge>
                  </div>
                  <p className="text-[11px] leading-relaxed text-muted-foreground">
                    {meta.zhDescription}
                  </p>
                </div>
                {onPromptInAgent ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => onPromptInAgent(meta.zhPrompt)}
                    className="w-full justify-center text-[11px]"
                  >
                    <SparklesIcon className="mr-1 size-3 text-warm-clay" />
                    在 AI 助手中创建 ({meta.commandText.trim()})
                  </Button>
                ) : null}
              </div>
            )
          })}
        </div>
      </SettingsSection>

      {/* Artifact Library */}
      <SettingsSection
        title={
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold">本机 Open Artifacts 作品库</h2>
            <Badge variant="secondary" className="text-[10px] tabular-nums">
              {status?.artifacts.length ?? 0}
            </Badge>
          </div>
        }
        description="展示当前 Open Artifacts 守护进程管理的作品，可直接就地打开编辑或清理。"
      >
        <div className="rounded-xl border border-border bg-card p-3">
          {!status || status.artifacts.length === 0 ? (
            <p className="py-6 text-center text-xs text-muted-foreground">
              暂无作品；在右侧 AI 助手输入 <code className="font-mono">/artifact slides</code> 即可创建第一份病例汇报。
            </p>
          ) : (
            <div className="space-y-2">
              {status.artifacts.slice(0, 30).map((item) => {
                const Icon = openArtifactTypeIcon(item.type)
                return (
                  <div
                    key={item.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/80 bg-background px-3 py-2"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span className="flex size-7 shrink-0 items-center justify-center rounded-md border border-border bg-selected-clay/60 text-warm-clay">
                        <Icon className="size-3.5" />
                      </span>
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-xs font-semibold text-foreground">
                            {item.title}
                          </span>
                          <Badge variant="secondary" className="h-4 px-1.5 text-[9.5px]">
                            {formatOpenArtifactTypeLabel(item.type)}
                          </Badge>
                        </div>
                        <div className="truncate font-mono text-[10px] text-muted-foreground">
                          {item.id} · {new Date(item.updatedAt).toLocaleString("zh-CN")}
                        </div>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={busyAction !== null}
                        onClick={() => void handleOpenItem(item)}
                      >
                        <ExternalLinkIcon className="mr-1 size-3" />
                        就地打开
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={busyAction !== null}
                        onClick={() => void handleDeleteItem(item)}
                        className="text-muted-foreground hover:text-destructive"
                      >
                        <Trash2Icon className="size-3" />
                      </Button>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </SettingsSection>
    </div>
  )
}
