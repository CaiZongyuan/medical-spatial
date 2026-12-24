import * as React from "react"
import { RefreshCwIcon, ServerIcon } from "lucide-react"
import type { HealthResponse } from "@medical-spatial/contracts"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { StudioDialog } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import type { StudioConnectionConfig } from "@/lib/studio-types"

export interface ConnectionDialogProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly connection: StudioConnectionConfig
  readonly health: HealthResponse | null
  readonly isConnecting: boolean
  readonly onApplyConnection: (next: StudioConnectionConfig) => Promise<void>
}

export function ConnectionDialog({
  open,
  onOpenChange,
  connection,
  health,
  isConnecting,
  onApplyConnection,
}: ConnectionDialogProps) {
  if (!open) return null
  return (
    <ConnectionDialogInner
      onOpenChange={onOpenChange}
      connection={connection}
      health={health}
      isConnecting={isConnecting}
      onApplyConnection={onApplyConnection}
    />
  )
}

function ConnectionDialogInner({
  onOpenChange,
  connection,
  health,
  isConnecting,
  onApplyConnection,
}: Omit<ConnectionDialogProps, "open">) {
  const [baseUrl, setBaseUrl] = React.useState(connection.baseUrl)
  const [workspaceId, setWorkspaceId] = React.useState(connection.workspaceId)
  const [token, setToken] = React.useState(
    connection.sessionToken ?? connection.token ?? "",
  )

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault()
    const trimmed = token.trim()
    await onApplyConnection({
      baseUrl: baseUrl.trim().replace(/\/+$/, ""),
      workspaceId: workspaceId.trim(),
      ...(trimmed
        ? trimmed.startsWith("ms_browser_")
          ? { sessionToken: trimmed }
          : { token: trimmed }
        : {}),
    })
    onOpenChange(false)
  }

  return (
    <StudioDialog
      open
      onOpenChange={onOpenChange}
      title="Core 服务连接与诊断"
      description="配置本地 Medical Spatial Core 地址、工作空间标识和授权凭据。凭据仅保存在当前标签页会话 (sessionStorage) 中，不会写入 URL。"
      testId="connection-dialog"
    >
      <form
        data-agent-hidden=""
        onSubmit={(e) => void handleSubmit(e)}
        className="flex flex-col gap-4"
      >
        <div className="flex flex-col gap-1.5">
          <label htmlFor="conn-base-url" className="text-xs font-medium">
            Core HTTP 地址
          </label>
          <Input
            id="conn-base-url"
            data-testid="conn-base-url-input"
            placeholder="http://127.0.0.1:43101（同源代理可留空）"
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
          />
        </div>

        <div className="flex flex-col gap-1.5">
          <label htmlFor="conn-workspace-id" className="text-xs font-medium">
            工作空间 ID
          </label>
          <Input
            id="conn-workspace-id"
            data-testid="conn-workspace-input"
            placeholder="留空自动从 /v1/health 发现"
            value={workspaceId}
            onChange={(e) => setWorkspaceId(e.target.value)}
          />
        </div>

        <div className="flex flex-col gap-1.5" data-agent-hidden="">
          <label htmlFor="conn-token" className="text-xs font-medium">
            Bearer 授权令牌
          </label>
          <Input
            id="conn-token"
            type="password"
            data-agent-secret=""
            data-testid="conn-token-input"
            placeholder="输入主控或受限项目令牌"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            autoComplete="off"
          />
        </div>

        {health ? (
          <div className="flex flex-col gap-1.5 rounded-xl border border-border bg-muted/50 p-3 text-xs">
            <div className="flex items-center justify-between">
              <span className="flex items-center gap-1.5 font-medium">
                <ServerIcon className="size-3.5 text-warm-clay" />
                {health.data.service.name} v{health.data.service.version}
              </span>
              <Badge variant={health.data.status === "ok" ? "default" : "secondary"}>
                {health.data.status}
              </Badge>
            </div>
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-muted-foreground">
              <span>SQLite: {health.data.sqlite.status}</span>
              <span>Worker: {health.data.worker.status}</span>
              <span>Node: {health.data.service.nodeVersion}</span>
            </div>
          </div>
        ) : null}

        <div className="flex items-center justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
          >
            关闭
          </Button>
          <Button
            type="submit"
            disabled={isConnecting}
            data-testid="conn-apply-btn"
          >
            <RefreshCwIcon
              data-icon="inline-start"
              className={isConnecting ? "animate-spin" : undefined}
            />
            连接并刷新
          </Button>
        </div>
      </form>
    </StudioDialog>
  )
}
