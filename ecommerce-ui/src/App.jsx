// src/App.jsx
// Kerangka aplikasi: navigasi dan peta halaman (routes).

import { Route, Routes } from 'react-router-dom'
import AuthProvider from './auth/AuthProvider'
import Navbar from './components/Navbar'
import RequireAuth from './components/RequireAuth'
import CartPage from './pages/CartPage'
import LoginPage from './pages/LoginPage'
import ProductDetailPage from './pages/ProductDetailPage'
import ProductListPage from './pages/ProductListPage'

export default function App() {
  return (
    <AuthProvider>
      <div className="shell">
        <Navbar />
        <main className="container">
          <Routes>
            <Route path="/" element={<ProductListPage />} />
            <Route path="/products/:id" element={<ProductDetailPage />} />
            <Route path="/login" element={<LoginPage />} />
            <Route
              path="/cart"
              element={
                <RequireAuth>
                  <CartPage />
                </RequireAuth>
              }
            />
            <Route path="*" element={<p>Halaman tidak ditemukan.</p>} />
          </Routes>
        </main>
      </div>
    </AuthProvider>
  )
}
