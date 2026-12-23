import { createElement, useEffect, useLayoutEffect, useRef } from "react"
import { mountStudio, type ViewerOptions } from "./viewer.js"

export interface MedicalSpatialProps extends ViewerOptions {
  className?: string
}

export function MedicalSpatial(props: MedicalSpatialProps) {
  const container = useRef<HTMLDivElement>(null)
  const callbacks = useRef(props)
  useLayoutEffect(() => { callbacks.current = props })
  const { connect, files, readOnly, className } = props
  const read = props.permissions?.includes("read")
  const navigate = props.permissions?.includes("navigate")
  const compute = props.permissions?.includes("compute")
  useEffect(() => {
    const studio = mountStudio(container.current!, {
      connect, files, readOnly,
      permissions: callbacks.current.permissions,
      onDirty: value => callbacks.current.onDirty?.(value),
      onStatus: value => callbacks.current.onStatus?.(value),
      onTools: tools => callbacks.current.onTools?.(tools),
    })
    return studio.dispose
  }, [connect, files, readOnly, read, navigate, compute])
  return createElement("div", { className, ref: container, style: { height: "100%", minHeight: 0 } })
}
