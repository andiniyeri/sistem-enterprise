// src/pages/ProductListPage.jsx
// Halaman daftar produk: data produk dari product-service, rating dari review-service.

import { getProductsWithRating } from '../api/aggregate'
import AsyncView from '../components/AsyncView'
import ProductCard from '../components/ProductCard'
import { useAsync } from '../hooks/useAsync'

export default function ProductListPage() {
  const { loading, data, error, reload } = useAsync(getProductsWithRating)

  return (
    <section>
      <h1>Produk</h1>
      <AsyncView loading={loading} error={error} onRetry={reload}>
        {data && (
          <>
            {data.meta.stale && (
              <p className="alert alert-info">
                Daftar produk ditampilkan dari data terakhir yang tersimpan. Stok dan harga mungkin
                belum yang terbaru.
              </p>
            )}
            <div className="grid">
              {data.products.map((product) => (
                <ProductCard key={product.id} product={product} />
              ))}
            </div>
          </>
        )}
      </AsyncView>
    </section>
  )
}