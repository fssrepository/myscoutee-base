import React, { useState } from 'react';

export default function Walk({ app }) {
  const [joined, setJoined] = useState(false);
  return (
    <main>
      <header>
        <strong>{app}</strong>
        <span>React {React.version.split('.')[0]} · Vite</span>
      </header>
      <article>
        <div className="landscape" />
        <section>
          <small>Saturday · 17:30</small>
          <h1>Sunset hike</h1>
          <p>Little Carpathians · 6 km</p>
          <footer>
            <span aria-live="polite">{joined ? '5 going, including you' : '4 going'}</span>
            <button type="button" onClick={() => setJoined(!joined)}>
              {joined ? 'Leave hike' : 'Join hike'}
            </button>
          </footer>
        </section>
      </article>
      <aside>Demo only · Your choice stays on this page.</aside>
    </main>
  );
}
