import { DurableObject } from 'cloudflare:workers'

export interface ModelSettings {
  model: string
  apiKey: string
}

interface SavedSettings extends ModelSettings {
  updatedAt: string
  revision: string
}

export interface AdminPassword {
  salt: string
  hash: string
}

interface AdminSession {
  id: string
  expiresAt: number
}

export interface SettingsBindings {
  MODEL: string
  UPSTREAM_API_KEY?: string
  UPSTREAM_BASE_URL: string
  MODEL_SETTINGS: DurableObjectNamespace<ModelSettingsStore>
}

export class ModelSettingsStore extends DurableObject {
  getSettings(): Promise<SavedSettings | undefined> {
    return this.ctx.storage.get<SavedSettings>('settings')
  }

  getAdminPassword(): Promise<AdminPassword | undefined> {
    return this.ctx.storage.get<AdminPassword>('adminPassword')
  }

  async hasAdminSession(id: string): Promise<boolean> {
    return this.isSessionValid(await this.ctx.storage.get<AdminSession>('adminSession'), id)
  }

  startAdminSession(id: string, expectedHash: string | null): Promise<boolean> {
    return this.ctx.storage.transaction(async (transaction) => {
      const existing = await transaction.get<AdminPassword>('adminPassword')
      if ((existing?.hash ?? null) !== expectedHash) return false
      await transaction.put<AdminSession>('adminSession', { id, expiresAt: Date.now() + 2 * 60 * 60 * 1000 })
      return true
    })
  }

  endAdminSession(id: string): Promise<void> {
    return this.ctx.storage.transaction(async (transaction) => {
      if (this.isSessionValid(await transaction.get<AdminSession>('adminSession'), id)) await transaction.delete('adminSession')
    })
  }

  saveAdminPassword(password: AdminPassword, sessionId: string): Promise<boolean> {
    return this.ctx.storage.transaction(async (transaction) => {
      if (!this.isSessionValid(await transaction.get<AdminSession>('adminSession'), sessionId)) return false
      await transaction.put('adminPassword', password)
      await transaction.delete('adminSession')
      return true
    })
  }

  saveSettings(settings: ModelSettings, expectedRevision: string | null, sessionId: string): Promise<boolean> {
    return this.ctx.storage.transaction(async (transaction) => {
      if (!this.isSessionValid(await transaction.get<AdminSession>('adminSession'), sessionId)) return false
      const existing = await transaction.get<SavedSettings>('settings')
      if ((existing?.revision ?? null) !== expectedRevision) return false
      const saved: SavedSettings = {
        ...settings,
        revision: crypto.randomUUID(),
        updatedAt: new Date().toISOString(),
      }
      await transaction.put('settings', saved)
      return true
    })
  }

  private isSessionValid(session: AdminSession | undefined, id: string): boolean {
    return session?.id === id && session.expiresAt > Date.now()
  }
}

export async function resolveSettings(env: SettingsBindings) {
  const store = env.MODEL_SETTINGS.getByName('active')
  const saved = await store.getSettings()
  return {
    store,
    model: saved?.model ?? env.MODEL,
    apiKey: saved?.apiKey ?? env.UPSTREAM_API_KEY ?? '',
    updatedAt: saved?.updatedAt,
    revision: saved?.revision ?? null,
  }
}

interface Message {
  role: 'system' | 'user'
  content: string
}

export function fetchCompletion(baseUrl: string, settings: ModelSettings, messages: Message[], maxTokens: number, signal?: AbortSignal): Promise<Response> {
  return fetch(baseUrl.replace(/\/+$/, '') + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + settings.apiKey },
    body: JSON.stringify({ model: settings.model, temperature: 0.1, max_tokens: maxTokens, stream: false, messages }),
    redirect: 'manual',
    signal,
  })
}

export async function readCompletion(response: Response): Promise<string> {
  const data = (await response.json()) as { choices?: { message?: { content?: unknown } }[] }
  const content = data.choices?.[0]?.message?.content
  return typeof content === 'string' ? content.trim() : ''
}
