import { useState, type FormEvent } from 'react'
import { ApiRequestError } from '@/api/client'
import type { SessionRequest } from '@/api/types'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { ThemeToggle } from '@/components/ThemeToggle'

interface LoginScreenProps {
  onSubmit: (credentials: SessionRequest) => Promise<void>
}

export function LoginScreen({ onSubmit }: LoginScreenProps) {
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    const login = String(data.get('login') ?? '')
    const password = String(data.get('password') ?? '')
    if (!login.trim() || !password) {
      setError('Введите логин и пароль.')
      return
    }
    setError(null)
    setPending(true)
    try {
      await onSubmit({ login, password })
    } catch (reason) {
      setError(reason instanceof ApiRequestError ? reason.error.message : 'Не удалось войти. Повторите позже.')
      setPending(false)
    }
  }

  return (
    <main className="relative flex min-h-0 flex-1 flex-col items-center gap-4 overflow-y-auto p-4 pt-[max(1rem,env(safe-area-inset-top))] pb-[max(1rem,env(safe-area-inset-bottom))]">
      <div className="self-end md:absolute md:top-4 md:right-4">
        <ThemeToggle />
      </div>
      <Card className="my-auto w-full max-w-sm">
        <CardHeader>
          <CardTitle>
            <h1>Вход в vibe-chat</h1>
          </CardTitle>
          <CardDescription>Введите логин и пароль, которые выдал организатор.</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={submit} noValidate className="flex flex-col gap-3">
            <Label htmlFor="login">Логин</Label>
            <Input
              id="login"
              name="login"
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              maxLength={64}
              required
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? 'login-error' : undefined}
            />
            <Label htmlFor="password">Пароль</Label>
            <Input
              id="password"
              name="password"
              type="password"
              autoComplete="current-password"
              maxLength={128}
              required
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? 'login-error' : undefined}
            />
            {error && (
              <p id="login-error" role="alert" className="text-sm [overflow-wrap:anywhere] text-destructive">
                {error}
              </p>
            )}
            <Button type="submit" disabled={pending}>
              Войти
            </Button>
          </form>
          <section aria-labelledby="access-info-title" className="mt-6 flex flex-col gap-2 text-sm text-muted-foreground">
            <h2 id="access-info-title" className="font-medium text-foreground">
              Как работает доступ
            </h2>
            <p>При повторном входе вы увидите свои диалоги на любом устройстве.</p>
            <p>Сеанс действует семь дней. Выход завершает сеанс только в этом браузере.</p>
          </section>
        </CardContent>
      </Card>
    </main>
  )
}
