/**
 * Minimal browser-safe EventEmitter shim for Vite 8 / Rolldown builds of
 * `@cornerstonejs/core` (which transitively bundles `xmlbuilder2` via `@kitware/vtk.js`).
 */
type Listener = (...args: unknown[]) => void

export class EventEmitter {
  private readonly events = new Map<string, Set<Listener>>()

  on(event: string, listener: Listener): this {
    let set = this.events.get(event)
    if (!set) {
      set = new Set()
      this.events.set(event, set)
    }
    set.add(listener)
    return this
  }

  addListener(event: string, listener: Listener): this {
    return this.on(event, listener)
  }

  once(event: string, listener: Listener): this {
    const wrapped: Listener = (...args) => {
      this.off(event, wrapped)
      listener(...args)
    }
    return this.on(event, wrapped)
  }

  off(event: string, listener: Listener): this {
    this.events.get(event)?.delete(listener)
    return this
  }

  removeListener(event: string, listener: Listener): this {
    return this.off(event, listener)
  }

  removeAllListeners(event?: string): this {
    if (event === undefined) {
      this.events.clear()
    } else {
      this.events.delete(event)
    }
    return this
  }

  emit(event: string, ...args: unknown[]): boolean {
    const set = this.events.get(event)
    if (!set || set.size === 0) return false
    for (const listener of [...set]) {
      listener(...args)
    }
    return true
  }
}

export default { EventEmitter }
