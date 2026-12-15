import { Component } from 'react';
import { recordError } from '../utils/problemCapture';

export class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error) {
    return { hasError: true, error };
  }

  componentDidCatch(error, errorInfo) {
    recordError(error, `screen crash${this.props.name ? `: ${this.props.name}` : ''}`);
    console.error(`[ErrorBoundary${this.props.name ? `: ${this.props.name}` : ''}]`, error, errorInfo);
  }

  componentDidUpdate(prevProps) {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, error: null });
    }
  }

  render() {
    if (this.state.hasError) {
      if (this.props.fallback) {
        return this.props.fallback;
      }

      return (
        <section className="error-boundary-fallback" role="alert">
          <h2>Unable to display {this.props.name || 'this view'}</h2>
          <p>Try opening this view again. Your session can continue running in the background.</p>
          <button
            className="btn-primary"
            onClick={() => this.setState({ hasError: false, error: null })}
          >
            Retry
          </button>
          {this.props.showReload && (
            <button className="btn-secondary" onClick={() => window.location.reload()}>
              Reload app
            </button>
          )}
        </section>
      );
    }

    return this.props.children;
  }
}
