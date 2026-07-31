import type { JSX } from 'react';

export function HomePage(): JSX.Element {
  return (
    <main className="shell">
      <section className="hero">
        <p className="eyebrow">Cognitive Review</p>
        <h1>Know what you merge.</h1>
        <p className="lede">
          Prove that a human understands a pull request before it reaches
          production.
        </p>
        <div className="status">
          <span aria-hidden="true" className="status-dot" />
          MVP foundation is ready
        </div>
      </section>
    </main>
  );
}
