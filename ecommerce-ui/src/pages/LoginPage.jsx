// src/pages/LoginPage.jsx
// Halaman login: username dan password, lalu kembali ke halaman yang tadi dituju.

import { useState } from 'react'
import { Navigate, useLocation, useNavigate } from 'react-router-dom'
import { useAuth } from '../auth/AuthContext'
import { describeError } from '../utils/format'

export default function LoginPage() {
  const { user, notice, login } = useAuth()
  const navigate = useNavigate()
  const location = useLocation()
  const from = location.state?.from ?? '/'

  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState(null)

  // Sudah login: tidak perlu melihat halaman ini.
  if (user) return <Navigate to={from} replace />

  async function handleSubmit(event) {
    event.preventDefault()
    setSubmitting(true)
    setError(null)

    try {
      await login(username, password)
      navigate(from, { replace: true })
    } catch (err) {
      setError(err)
      setSubmitting(false)
    }
  }

  return (
    <section>
      <h1>Masuk</h1>

      {notice && <p className="alert alert-info">{notice}</p>}

      <form className="form" onSubmit={handleSubmit}>
        <label>
          Username
          <input
            value={username}
            autoComplete="username"
            onChange={(e) => setUsername(e.target.value)}
            required
          />
        </label>

        <label>
          Password
          <input
            type="password"
            value={password}
            autoComplete="current-password"
            onChange={(e) => setPassword(e.target.value)}
            required
          />
        </label>

        {error && <p className="alert alert-error">{describeError(error)}</p>}

        <button type="submit" disabled={submitting}>
          {submitting ? 'Memeriksa...' : 'Masuk'}
        </button>
      </form>

      <p className="muted">Akun contoh: budi, siti, atau admin. Password: rahasia123</p>
    </section>
  )
}
