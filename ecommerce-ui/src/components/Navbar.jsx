// src/components/Navbar.jsx
// Menu navigasi, nama user yang sedang login, dan tombol keluar.

import { NavLink } from 'react-router-dom'
import { useAuth } from '../auth/AuthContext'

export default function Navbar() {
  const { user, logout } = useAuth()

  return (
    <header className="navbar">
      <NavLink to="/" className="logo">
        <span className="logo-icon">&#x1F6CD;</span>
        Toko Online
      </NavLink>

      <nav className="nav-links">
        <NavLink to="/" end>
          Produk
        </NavLink>
        <NavLink to="/cart">Keranjang</NavLink>
      </nav>

      <div className="nav-right">
        {user ? (
          <div className="user">
            <span>
              {user.name}
              {user.role === 'admin' && ' (admin)'}
            </span>
            <button type="button" onClick={logout}>
              Keluar
            </button>
          </div>
        ) : (
          <NavLink to="/login">Masuk</NavLink>
        )}
        <NavLink to="/cart" className="btn-dark">
          &#x1F6D2; Keranjang
        </NavLink>
      </div>
    </header>
  )
}
