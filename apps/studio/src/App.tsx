import { useCallback, useState } from "react"
import { RefreshCwIcon } from "lucide-react"
import {
  HealthResponseSchema,
  type HealthResponse,
} from "@medical-spatial/contracts"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"

export interface StudioAppProps {
  apiBaseUrl?: string
  fetchImpl?: typeof fetch
}

export function App({ apiBaseUrl = "", fetchImpl }: StudioAppProps = {}) {
  const [probeCount, setProbeCount] = useState(0)
  const [activeTab, setActiveTab] = useState("health")
  const [health, setHealth] = useState<HealthResponse | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [isChecking, setIsChecking] = useState(false)

  const checkHealth = useCallback(async () => {
    setIsChecking(true)
    setErrorMessage(null)
    try {
      const fn = fetchImpl ?? globalThis.fetch.bind(globalThis)
      const res = await fn(`${apiBaseUrl.replace(/\/+$/, "")}/v1/health`)
      if (!res.ok) {
        throw new Error(`Core Service HTTP ${res.status}`)
      }
      const parsed = HealthResponseSchema.parse(await res.json())
      setHealth(parsed)
      setProbeCount((count) => count + 1)
    } catch (err) {
      setHealth(null)
      setErrorMessage(
        err instanceof Error ? err.message : "Unable to reach Core Service",
      )
      setProbeCount((count) => count + 1)
    } finally {
      setIsChecking(false)
    }
  }, [apiBaseUrl, fetchImpl])

  const statusLabel = health
    ? health.data.status
    : errorMessage
      ? "unreachable"
      : "idle"

  const statusVariant =
    statusLabel === "ok"
      ? "default"
      : statusLabel === "degraded"
        ? "secondary"
        : statusLabel === "unreachable"
          ? "destructive"
          : "outline"

  return (
    <main className="mx-auto flex min-h-svh max-w-2xl flex-col gap-6 p-6">
      <header className="flex flex-wrap items-center justify-between gap-4 border-b border-border pb-4">
        <div className="flex flex-col gap-1">
          <h1 className="text-lg font-semibold text-foreground">
            Medical Spatial Studio
          </h1>
          <p className="text-sm text-muted-foreground">
            M0 bootstrap shell · React 19 + Vite + shadcn UI SDK base
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Badge variant={statusVariant} data-testid="studio-health-badge">
            {statusLabel}
          </Badge>
          <Button
            type="button"
            size="sm"
            disabled={isChecking}
            onClick={() => void checkHealth()}
            data-testid="studio-probe-btn"
          >
            <RefreshCwIcon data-icon="inline-start" />
            Check Core Health
          </Button>
        </div>
      </header>

      <Tabs
        value={activeTab}
        onValueChange={(value) => {
          if (typeof value === "string") setActiveTab(value)
        }}
        className="w-full"
      >
        <TabsList>
          <TabsTrigger value="health" data-testid="tab-health">
            Core Health
          </TabsTrigger>
          <TabsTrigger value="coordinates" data-testid="tab-coordinates">
            Coordinate Rules
          </TabsTrigger>
          <TabsTrigger value="components" data-testid="tab-components">
            UI SDK Components
          </TabsTrigger>
        </TabsList>

        <TabsContent value="health" className="pt-2">
          <div className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4 text-card-foreground">
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>Probes run: <strong data-testid="studio-probe-count">{probeCount}</strong></span>
              <span>Active tab: {activeTab}</span>
            </div>
            {health ? (
              <pre
                className="overflow-x-auto rounded-md bg-muted p-3 font-mono text-xs"
                data-testid="studio-health-json"
              >
                {JSON.stringify(health, null, 2)}
              </pre>
            ) : errorMessage ? (
              <p className="text-sm text-destructive" data-testid="studio-health-error">
                {errorMessage}
              </p>
            ) : (
              <p className="text-sm text-muted-foreground">
                Click &ldquo;Check Core Health&rdquo; to query GET /v1/health via public contracts.
              </p>
            )}
          </div>
        </TabsContent>

        <TabsContent value="coordinates" className="pt-2">
          <div className="flex flex-col gap-2 rounded-lg border border-border bg-card p-4 text-sm text-card-foreground">
            <p className="font-medium">Canonical Spatial Invariants</p>
            <ul className="list-disc pl-5 text-muted-foreground">
              <li>Zero-based voxel center indexing</li>
              <li>Patient LPS coordinates in millimeters (mm)</li>
              <li>Logical grid dimensions in XYZ order; memory arrays in ZYX (X-fastest)</li>
              <li>Row-major invertible 4x4 affine matrices (voxelToWorld)</li>
            </ul>
          </div>
        </TabsContent>

        <TabsContent value="components" className="pt-2">
          <div className="flex flex-col gap-2 rounded-lg border border-border bg-card p-4 text-sm text-card-foreground">
            <p className="font-medium">Generated shadcn UI SDK Components</p>
            <p className="text-muted-foreground">
              Generated with shadcn CLI (--base ui-sdk, style ui-sdk-nova): Button, Tabs, Badge.
            </p>
          </div>
        </TabsContent>
      </Tabs>
    </main>
  )
}

export default App
