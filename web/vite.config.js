import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { fileURLToPath, URL } from 'node:url'

const backend = process.env.VITE_BACKEND_URL || 'http://localhost:5052'

// 通过公网域名 + 反向代理访问 dev server 时，Vite 6 会校验 Host 白名单并拒绝未知域名。
// 用 VITE_ALLOWED_HOSTS=example.com,.example.com 放行；'.' 前缀表示允许该域名的所有子域。
const allowedHosts = (process.env.VITE_ALLOWED_HOSTS || '')
  .split(',').map(s => s.trim()).filter(Boolean)

export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) }
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: false,
    ...(allowedHosts.length ? { allowedHosts } : {}),
    // 保留浏览器访问的 Host 和端口，供后端校验同源请求。
    proxy: {
      '/api': { target: backend, changeOrigin: false },
      '/d': { target: backend, changeOrigin: false },
      '/dl': { target: backend, changeOrigin: false },
      '/health': { target: backend, changeOrigin: false },
      '/ready': { target: backend, changeOrigin: false },
      // 分享记录的下载 / 打包下载是后端路由。/s/<id> 本身是前端页面，
      // 因此只代理带 /raw 或 /zip 的路径，不能把整个 /s 前缀都转给后端。
      '^/s/[^/]+/(raw|zip)(/|$)': { target: backend, changeOrigin: false }
    }
  },
  build: {
    outDir: '../dist',
    emptyOutDir: true,
    target: 'es2020',
    chunkSizeWarningLimit: 1600,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('pdfjs-dist')) return 'pdf'
          if (id.includes('highlight.js')) return 'highlight'
          if (id.includes('hls.js') || id.includes('flv.js')) return 'video'
          if (id.includes('node_modules/vue') || id.includes('@vue')) return 'vue'
        }
      }
    }
  }
})
