
import express from 'express'
import { rejectUnauthenticated } from './auth.js'

const READ = ['GET']
const WRITE = ['POST', 'PUT', 'PATCH', 'DELETE']
const ALL = [...READ, ...WRITE]

// Aturan akses. Dibaca dari atas ke bawah.
// Aturan pertama yang cocok akan digunakan.
//
// access:
// - public = siapa saja boleh mengakses
// - login  = harus login
// - admin  = harus menjadi admin
//
// ownerInPath / ownerInBody:
// user_id pada request harus sama dengan user yang login.

const rules = [
  // Siapa saja boleh membaca katalog dan review.
  {
    methods: READ,
    path: /^\/products(\/\d+)?$/,
    access: 'public',
  },
  {
    methods: READ,
    path: /^\/reviews\/product\/\d+$/,
    access: 'public',
  },
  {
    methods: READ,
    path: /^\/catalog$/,
    access: 'public',
  },

  // Mengubah produk hanya boleh dilakukan admin.
  {
    methods: WRITE,
    path: /^\/products(\/\d+)?$/,
    access: 'admin',
  },

  // Harus login dan data harus milik sendiri.
  {
    methods: ['POST'],
    path: /^\/reviews$/,
    access: 'login',
    ownerInBody: 'user_id',
  },
  {
    methods: ['POST'],
    path: /^\/carts$/,
    access: 'login',
    ownerInBody: 'user_id',
  },
  {
    methods: ALL,
    path: /^\/carts\/(\d+)$/,
    access: 'login',
    ownerInPath: 1,
  },
  // Hanya admin yang boleh melihat semua pesanan.
  {
    methods: READ,
    path: /^\/orders$/,
    access: 'admin',
  },
  {
    methods: ['POST'],
    path: /^\/orders$/,
    access: 'login',
    ownerInBody: 'user_id',
  },
  {
    methods: READ,
    path: /^\/orders\/user\/(\d+)$/,
    access: 'login',
    ownerInPath: 1,
  },
  {
    methods: READ,
    path: /^\/health\/circuits$/,
    access: 'admin',
  },

  // Harus login saja.
  // Kepemilikan data diperiksa oleh service terkait.
  {
    methods: ALL,
    path: /^\/carts\/items\/\d+$/,
    access: 'login',
  },
  {
    methods: ALL,
    path: /^\/orders\/\d+(\/pay)?$/,
    access: 'login',
  },
  
]

// Membaca body JSON hanya untuk request
// yang membutuhkan pemeriksaan isi data.
const parseJson = express.json({ limit: '100kb' })

const readBody = (req, res) =>
  new Promise((resolve, reject) => {
    parseJson(req, res, (error) => {
      if (error) {
        reject(error)
      } else {
        resolve()
      }
    })
  })

export async function authorize(req, res, next) {
  let match = null

  // Mencari aturan berdasarkan HTTP method dan path.
  const rule = rules.find((candidate) => {
    if (!candidate.methods.includes(req.method)) {
      return false
    }

    match = candidate.path.exec(req.path)

    return match !== null
  })

  // Tidak ada aturan yang cocok: tolak request.
  if (!rule) {
    return res.status(404).json({
      message: 'Rute tidak ditemukan',
    })
  }

  // Rute publik tidak membutuhkan autentikasi.
  if (rule.access === 'public') {
    return next()
  }

  // Pengguna wajib login.
  if (!req.user) {
    return rejectUnauthenticated(req, res)
  }

  // Hanya admin yang boleh mengubah produk.
  if (rule.access === 'admin' && req.user.role !== 'admin') {
    return res.status(403).json({
      message: 'Hanya admin yang boleh melakukan ini',
    })
  }

  // Admin boleh mengakses data siapa pun.
  // User biasa hanya boleh mengakses data miliknya sendiri.
  if (
    req.user.role !== 'admin' &&
    (rule.ownerInPath || rule.ownerInBody)
  ) {
    let ownerId

    if (rule.ownerInPath) {
      ownerId = Number(match[rule.ownerInPath])
    } else {
      try {
        await readBody(req, res)
      } catch (error) {
        const tooLarge = error.status === 413

        return res.status(tooLarge ? 413 : 400).json({
          message: tooLarge
            ? 'Body request terlalu besar'
            : 'Body request harus berupa JSON yang valid',
        })
      }

      const value = req.body?.[rule.ownerInBody]

      if (value === undefined) {
        return res.status(400).json({
          message: `${rule.ownerInBody} wajib diisi`,
        })
      }

      ownerId = Number(value)
    }

    // Memastikan data benar-benar milik user yang login.
    if (ownerId !== req.user.id) {
      return res.status(403).json({
        message: 'Kamu tidak boleh mengakses data milik user lain',
      })
    }
  }

  next()
}
