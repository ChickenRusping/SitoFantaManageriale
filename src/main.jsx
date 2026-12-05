import { StrictMode, useLayoutEffect } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.jsx'
import { SiteErrorBoundary } from './ServiceScreen.jsx'

function Root() {
  useLayoutEffect(() => {
    document.dispatchEvent(new Event('fcm:ready'))
  }, [])

  return (
    <SiteErrorBoundary>
      <App />
    </SiteErrorBoundary>
  )
}

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <Root />
  </StrictMode>,
)
