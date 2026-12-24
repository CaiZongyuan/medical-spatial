import { createElement, useEffect, useLayoutEffect, useRef } from "react"
import { mountStudio, type ViewerOptions } from "./viewer.js"

export interface MedicalSpatialProps extends ViewerOptions {
  className?: string
}

export function computeFilesKey(files: readonly File[] | undefined): string {
  if (!files || files.length === 0) return ""
  return files
    .map((file) => `${file.name}\0${file.size}\0${file.lastModified}\0${file.type}`)
    .join("\u0001")
}

export function MedicalSpatial(props: MedicalSpatialProps) {
  const container = useRef<HTMLDivElement>(null)
  const latestProps = useRef(props)
  useLayoutEffect(() => {
    latestProps.current = props
  })
  const { connect, readOnly, className } = props
  const filesKey = computeFilesKey(props.files)
  const read = props.permissions?.includes("read")
  const navigate = props.permissions?.includes("navigate")
  const compute = props.permissions?.includes("compute")
  useEffect(() => {
    const studio = mountStudio(container.current!, {
      connect,
      files: latestProps.current.files,
      readOnly,
      permissions: latestProps.current.permissions,
      onDirty: (value) => latestProps.current.onDirty?.(value),
      onStatus: (value) => latestProps.current.onStatus?.(value),
      onTools: (tools) => latestProps.current.onTools?.(tools),
      onError: (error) => latestProps.current.onError?.(error),
    })
    return studio.dispose
  }, [connect, filesKey, readOnly, read, navigate, compute])
  return createElement("div", {
    className,
    ref: container,
    style: { height: "100%", minHeight: 0 },
  })
}
