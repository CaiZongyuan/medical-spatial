import * as React from "react"
import { AlertTriangleIcon, FolderPlusIcon, RefreshCwIcon } from "lucide-react"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { StudioDialog } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { toStudioDiagnosticError } from "@/lib/studio-core"
import type { StudioDiagnosticError } from "@/lib/studio-types"

export interface CreateProjectDialogProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly onCreateProject: (params: {
    readonly name: string
    readonly projectId?: string
  }) => Promise<void>
}

export function CreateProjectDialog({
  open,
  onOpenChange,
  onCreateProject,
}: CreateProjectDialogProps) {
  if (!open) return null
  return (
    <CreateProjectDialogInner
      onOpenChange={onOpenChange}
      onCreateProject={onCreateProject}
    />
  )
}

function CreateProjectDialogInner({
  onOpenChange,
  onCreateProject,
}: Omit<CreateProjectDialogProps, "open">) {
  const [name, setName] = React.useState("")
  const [projectId, setProjectId] = React.useState("")
  const [isSubmitting, setIsSubmitting] = React.useState(false)
  const [error, setError] = React.useState<StudioDiagnosticError | null>(null)

  const handleSubmit = async (event?: React.FormEvent) => {
    event?.preventDefault()
    const trimmedName = name.trim()
    if (!trimmedName) return
    setIsSubmitting(true)
    setError(null)
    try {
      await onCreateProject({
        name: trimmedName,
        ...(projectId.trim() ? { projectId: projectId.trim() } : {}),
      })
      setName("")
      setProjectId("")
      onOpenChange(false)
    } catch (err) {
      const diag =
        err && typeof err === "object" && "code" in err && "message" in err
          ? toStudioDiagnosticError(
              new Error(String((err as StudioDiagnosticError).message)),
              "创建研究项目失败。",
            )
          : toStudioDiagnosticError(err, "创建研究项目失败。")
      setError({
        ...diag,
        ...(err &&
        typeof err === "object" &&
        "code" in err &&
        typeof (err as { code?: unknown }).code === "string"
          ? { code: (err as { code: string }).code }
          : {}),
      })
    } finally {
      setIsSubmitting(false)
    }
  }

  return (
    <StudioDialog
      open
      onOpenChange={(next) => {
        if (!isSubmitting) onOpenChange(next)
      }}
      title="新建研究项目"
      description="在当前 Core 工作空间中创建独立的研究项目作用域，用于隔离检查、分割与草稿。"
      testId="create-project-dialog"
    >
      <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <label
            htmlFor="create-project-name"
            className="text-xs font-medium text-foreground"
          >
            项目名称 <span className="text-destructive">*</span>
          </label>
          <Input
            id="create-project-name"
            data-testid="create-project-name-input"
            placeholder="例如：肝脏病灶分割研究 A"
            maxLength={120}
            value={name}
            onChange={(e) => setName(e.target.value)}
            disabled={isSubmitting}
            autoFocus
            required
          />
        </div>

        <div className="flex flex-col gap-1.5">
          <label
            htmlFor="create-project-id"
            className="text-xs font-medium text-foreground"
          >
            项目标识（可选）
          </label>
          <Input
            id="create-project-id"
            data-testid="create-project-id-input"
            placeholder="留空由 Core 自动分配（仅字母、数字、连字符）"
            maxLength={64}
            value={projectId}
            onChange={(e) => setProjectId(e.target.value)}
            disabled={isSubmitting}
          />
          <p className="text-[11px] text-muted-foreground">
            两个不同项目导入同一来源 CT 与 SEG 后将拥有独立修订和草稿，互不干扰。
          </p>
        </div>

        {error ? (
          <Alert variant="destructive" data-testid="create-project-error">
            <div className="flex items-center gap-2">
              <AlertTriangleIcon className="size-4 shrink-0" />
              <AlertTitle>创建失败 ({error.code})</AlertTitle>
            </div>
            <AlertDescription>{error.message}</AlertDescription>
          </Alert>
        ) : null}

        <div className="flex items-center justify-end gap-2 pt-1">
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={isSubmitting}
          >
            取消
          </Button>
          <Button
            type="submit"
            disabled={isSubmitting || !name.trim()}
            data-testid="create-project-submit-btn"
          >
            {isSubmitting ? (
              <RefreshCwIcon data-icon="inline-start" className="animate-spin" />
            ) : (
              <FolderPlusIcon data-icon="inline-start" />
            )}
            {isSubmitting ? "正在创建…" : "创建项目"}
          </Button>
        </div>
      </form>
    </StudioDialog>
  )
}
