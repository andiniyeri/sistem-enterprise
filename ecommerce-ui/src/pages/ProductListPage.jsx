// src/pages/ProductListPage.jsx
import { useMemo, useState } from 'react'
import { getProductsWithRating } from '../api/aggregate'
import AsyncView from '../components/AsyncView'
import { IconSearch } from '../components/Icons'
import ProductCard from '../components/ProductCard'
import { useAsync } from '../hooks/useAsync'

const STOCK_FILTERS = [
  { value: 'all', label: 'Semua' },
  { value: 'in_stock', label: 'Tersedia' },
  { value: 'out_of_stock', label: 'Stok Habis' },
]

export default function ProductListPage() {
  const { loading, data, error, reload } = useAsync(getProductsWithRating)
  const [query, setQuery] = useState('')
  const [stockFilter, setStockFilter] = useState('all')
  const [minRating, setMinRating] = useState('0')
  const [minPrice, setMinPrice] = useState('')
  const [maxPrice, setMaxPrice] = useState('')
  const [sortBy, setSortBy] = useState('default')

  const normalizedQuery = query.trim().toLowerCase()
  const parsedMinPrice = minPrice.trim() === '' ? null : Number(minPrice)
  const parsedMaxPrice = maxPrice.trim() === '' ? null : Number(maxPrice)
  const parsedMinRating = Number(minRating)

  const hasActiveFilter =
    normalizedQuery !== '' ||
    stockFilter !== 'all' ||
    parsedMinRating > 0 ||
    parsedMinPrice !== null ||
    parsedMaxPrice !== null ||
    sortBy !== 'default'

  function resetFilters() {
    setQuery('')
    setStockFilter('all')
    setMinRating('0')
    setMinPrice('')
    setMaxPrice('')
    setSortBy('default')
  }

  const filteredProducts = useMemo(() => {
    if (!data) return []

    const list = data.products.filter((product) => {
      const matchesQuery =
        !normalizedQuery ||
        `${product.name} ${product.description ?? ''}`
          .toLowerCase()
          .includes(normalizedQuery)

      const stock = Number(product.stock ?? 0)
      const matchesStock =
        stockFilter === 'all' ||
        (stockFilter === 'in_stock' && stock > 0) ||
        (stockFilter === 'out_of_stock' && stock <= 0)

      const price = Number(product.price ?? 0)
      const matchesMinPrice =
        parsedMinPrice === null ||
        Number.isNaN(parsedMinPrice) ||
        price >= parsedMinPrice
      const matchesMaxPrice =
        parsedMaxPrice === null ||
        Number.isNaN(parsedMaxPrice) ||
        price <= parsedMaxPrice

      const avgRating = Number(product.rating?.average_rating ?? 0)
      const matchesRating = parsedMinRating === 0 || avgRating >= parsedMinRating

      return (
        matchesQuery &&
        matchesStock &&
        matchesMinPrice &&
        matchesMaxPrice &&
        matchesRating
      )
    })

    if (sortBy === 'price_asc') {
      return [...list].sort((a, b) => Number(a.price) - Number(b.price))
    }
    if (sortBy === 'price_desc') {
      return [...list].sort((a, b) => Number(b.price) - Number(a.price))
    }
    if (sortBy === 'rating_desc') {
      return [...list].sort(
        (a, b) =>
          Number(b.rating?.average_rating ?? 0) -
          Number(a.rating?.average_rating ?? 0),
      )
    }
    if (sortBy === 'name_asc') {
      return [...list].sort((a, b) => a.name.localeCompare(b.name, 'id'))
    }

    return list
  }, [
    data,
    normalizedQuery,
    stockFilter,
    parsedMinPrice,
    parsedMaxPrice,
    parsedMinRating,
    sortBy,
  ])

  return (
    <div className="page-section">
      {/* Minimalist Editorial Hero */}
      <section className="hero">
        <div className="hero-orb" aria-hidden="true" />
        <div className="hero-content">
          <span className="eyebrow">Kurasi Perangkat</span>
          <h1>Perangkat pilihan untuk produktivitas harian.</h1>
          <p className="hero-subtitle">
            Desain ringkas, performa andal — jelajahi koleksi laptop, ponsel, dan aksesori di GadgetHub.
          </p>
        </div>
      </section>

      {/* Catalog Toolbar & Filters */}
      <section aria-labelledby="catalog-heading">
        <div className="catalog-toolbar">
          <div>
            <h2 id="catalog-heading" className="section-heading">
              Katalog Produk
            </h2>
            {data && (
              <p className="muted">
                Menampilkan {filteredProducts.length} dari {data.products.length} produk
              </p>
            )}
          </div>

          <div className="search-field">
            <label htmlFor="product-search-input" className="sr-only">
              Cari produk
            </label>
            <span className="search-icon">
              <IconSearch size={17} />
            </span>
            <input
              id="product-search-input"
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Cari produk atau deskripsi..."
            />
          </div>
        </div>

        <div className="filter-bar" role="region" aria-label="Filter produk">
          <div className="filter-pills" role="group" aria-label="Filter stok">
            {STOCK_FILTERS.map((item) => (
              <button
                key={item.value}
                type="button"
                className={`pill-btn ${stockFilter === item.value ? 'is-active' : ''}`}
                onClick={() => setStockFilter(item.value)}
              >
                {item.label}
              </button>
            ))}
          </div>

          <div className="filter-controls">
            <div className="price-range">
              <label htmlFor="filter-min-price" className="sr-only">
                Harga minimum
              </label>
              <input
                id="filter-min-price"
                type="number"
                min="0"
                inputMode="numeric"
                placeholder="Harga min"
                value={minPrice}
                onChange={(e) => setMinPrice(e.target.value)}
              />
              <span className="muted" aria-hidden="true">–</span>
              <label htmlFor="filter-max-price" className="sr-only">
                Harga maksimum
              </label>
              <input
                id="filter-max-price"
                type="number"
                min="0"
                inputMode="numeric"
                placeholder="Harga maks"
                value={maxPrice}
                onChange={(e) => setMaxPrice(e.target.value)}
              />
            </div>

            <div className="filter-select-wrap">
              <label htmlFor="filter-rating" className="sr-only">
                Filter rating
              </label>
              <select
                id="filter-rating"
                value={minRating}
                onChange={(e) => setMinRating(e.target.value)}
              >
                <option value="0">Semua Rating</option>
                <option value="4">4★ ke atas</option>
                <option value="3">3★ ke atas</option>
              </select>
            </div>

            <div className="filter-select-wrap">
              <label htmlFor="filter-sort" className="sr-only">
                Urutkan produk
              </label>
              <select
                id="filter-sort"
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value)}
              >
                <option value="default">Urutkan: Default</option>
                <option value="price_asc">Harga: Terendah</option>
                <option value="price_desc">Harga: Tertinggi</option>
                <option value="rating_desc">Rating Tertinggi</option>
                <option value="name_asc">Nama A–Z</option>
              </select>
            </div>

            {hasActiveFilter && (
              <button
                type="button"
                className="btn-ghost btn-sm"
                onClick={resetFilters}
              >
                Reset
              </button>
            )}
          </div>
        </div>

        <AsyncView loading={loading} error={error} onRetry={reload}>
          {data && (
            <>
              {data.meta?.stale && (
                <p className="alert alert-info">
                  Daftar produk ditampilkan dari data terakhir yang tersimpan.
                  Stok dan harga mungkin belum yang terbaru.
                </p>
              )}

              {filteredProducts.length > 0 ? (
                <div className="product-grid">
                  {filteredProducts.map((product) => (
                    <ProductCard key={product.id} product={product} />
                  ))}
                </div>
              ) : (
                <div className="empty-state" role="status">
                  <p className="muted">
                    {hasActiveFilter
                      ? 'Tidak ada produk yang sesuai dengan filter atau pencarian Anda.'
                      : 'Belum ada produk tersedia.'}
                  </p>
                  {hasActiveFilter && (
                    <button type="button" className="btn-ghost btn-sm" onClick={resetFilters}>
                      Reset Filter
                    </button>
                  )}
                </div>
              )}
            </>
          )}
        </AsyncView>
      </section>
    </div>
  )
}
