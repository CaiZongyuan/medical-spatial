import { AlertTriangleIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { StudioDialog } from "@/components/ui/dialog"
import type { StudioCommitLifecycle } from "@/lib/studio-draft-controller"

export interface UnsavedLeaveDialogProps {
  readonly open: boolean
  readonly unconfirmedCount: number
  readonly commitLifecycle: StudioCommitLifecycle
  readonly destinationLabel: string
  readonly onStay: () => void
  readonly onDiscardAndLeave: () => void
}

export function UnsavedLeaveDialog({
  open,
  unconfirmedCount,
  commitLifecycle,
  destinationLabel,
  onStay,
  onDiscardAndLeave,
}: UnsavedLeaveDialogProps) {
  const statusHint =
    commitLifecycle === "conflict"
      ? "当前存在版本冲突（409 REVISION_CONFLICT）尚未解决的局部编辑。"
      : commitLifecycle === "retry"
        ? "当前存在失败待重试的局部编辑（尚未收到 Core 持久化回执）。"
        : "当前仍有编辑操作正在提交中，尚未收到 Core 持久化回执。"

  return (
    <StudioDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onStay()
      }}
      title="有未确认编辑，确定离开当前检查吗？"
      description={`即将前往：${destinationLabel}`}
      testId="unsaved-leave-dialog"
      maxWidthClassName="max-w-md"
    >
      <div className="flex items-start gap-3 rounded-xl border border-amber-500/35 bg-amber-500/10 p-3 text-xs text-foreground">
        <AlertTriangleIcon className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" />
        <div className="flex flex-col gap-1">
          <p className="font-medium">
            {statusHint}
          </p>
          <p className="text-muted-foreground">
            待确认操作数：{Math.max(1, unconfirmedCount)} 笔。如果现在离开，未获回执的本地预览将被丢弃，Core 仅保留此前已确认保存的修订。
          </p>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
        <Button
          type="button"
          variant="destructive"
          size="sm"
          onClick={onDiscardAndLeave}
          data-agent-confirm="放弃未确认的本地编辑并离开当前检查"
          data-testid="unsaved-leave-discard-btn"
        >
          放弃未确认编辑并离开
        </Button>
        <Button
          type="button"
          variant="default"
          size="sm"
          autoFocus
          onClick={onStay}
          data-testid="unsaved-leave-stay-btn"
        >
          留在此页
        </Button>
      </div>
    </StudioDialog>
  )
}
