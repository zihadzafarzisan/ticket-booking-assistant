import React from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./styles.css";

interface ErrorBoundaryState {
  error: Error | null;
}

class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  render() {
    if (this.state.error) {
      return (
        <div
          role="alert"
          style={{
            maxWidth: 520,
            margin: "64px auto",
            padding: 24,
            background: "#fff",
            border: "1px solid #fecaca",
            borderRadius: 8,
            fontFamily: "system-ui, sans-serif",
          }}
        >
          <h2 style={{ marginTop: 0, color: "#b91c1c" }}>
            Dashboard encountered an unexpected error
          </h2>
          <p style={{ color: "#565051" }}>{this.state.error.message}</p>
          <button
            type="button"
            className="button primary"
            onClick={() => window.location.reload()}
          >
            Reload dashboard
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
);
