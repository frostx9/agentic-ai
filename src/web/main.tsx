import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { createRoot } from 'react-dom/client';

import { chatResponse, maxQuestionLength } from '../chat.ts';
import type { ChatResponse } from '../chat.ts';
import './styles.css';

const prompts = [
  { label: 'Am I ready to release?', question: 'Is the demo release ready?' },
  { label: 'Find blockers', question: 'What’s blocking this release?' },
  { label: 'Review CI checks', question: 'Which CI checks are pending?' },
];
const sourceLabels = { filesystem: 'Checklist', github: 'GitHub', linear: 'Linear' } as const;
const verdictDescription = {
  Ready: 'All required gates are confirmed.',
  Blocked: 'At least one required gate is blocking this release.',
  Unknown: 'Some required evidence is still unverified.',
};
const gateStateLabel = {
  passed: 'Passed', failed: 'Failed', pending: 'Pending', unverified: 'Unverified', open: 'Open', resolved: 'Resolved',
};

type Message = { requestId: number; question: string } & (
  { result: ChatResponse } | { error: string }
);

function Signal({ className = '' }: { className?: string }) {
  return <span className={`signal ${className}`} aria-hidden="true"><i></i><i></i><i></i></span>;
}

function ReportCard({ result }: { result: ChatResponse }) {
  const { report, view } = result;
  const gates = report.gates.filter((gate) => view === 'summary' ||
    (view === 'checks' && gate.source === 'github') || (view === 'blockers' && (gate.state === 'failed' || gate.state === 'open')));
  const heading = view === 'checks' ? 'Required CI checks' : view === 'blockers' ? 'Confirmed blockers' : 'Required gates';

  return <article className="report-card">
    <div className={`verdict-panel ${report.verdict.toLowerCase()}`}>
      <span className="verdict-symbol" aria-hidden="true">{report.verdict === 'Ready' ? '✓' : report.verdict === 'Blocked' ? '!' : '?'}</span>
      <div><h2>{report.verdict}</h2><p>{verdictDescription[report.verdict]}</p></div>
    </div>
    <dl className="report-meta">
      <div><dt>Observed</dt><dd><time dateTime={report.observedAt}>{new Date(report.observedAt).toLocaleString()}</time></dd></div>
      {report.candidateSha && <div><dt>Candidate SHA</dt><dd><code>{report.candidateSha}</code></dd></div>}
    </dl>
    <section className="report-section" aria-label={heading}>
      <h3>{heading}</h3>
      {gates.length === 0 ? <p className="muted">{view === 'blockers' ? 'No confirmed blockers.' : 'No verified gate details are available.'}</p>
        : <ul className="gate-list">{gates.map((gate) => <li key={`${gate.source}:${gate.label}`}>
            <div><strong>{gate.label}</strong>{gate.owner !== undefined && <small>{gate.owner}</small>}</div>
            <span className={`gate-state ${gate.state}`}><span aria-hidden="true"></span>{gateStateLabel[gate.state]}</span>
          </li>)}</ul>}
    </section>
    {report.gaps.length > 0 && <section className="report-section" aria-label="Evidence gaps">
      <h3>Evidence gaps</h3>
      <ul className="gap-list">{report.gaps.map((gap, index) => <li key={`${gap.source}:${index}`}>
        <strong>{gap.gate ?? sourceLabels[gap.source]}</strong> · {gap.message}
      </li>)}</ul>
    </section>}
    {report.citations.length > 0 && <footer className="citations">
      <h3>Sources</h3>
      <ul>{report.citations.map((citation) => <li key={citation.source}>
        {citation.href ? <a href={citation.href} target="_blank" rel="noreferrer">{citation.label}<span aria-hidden="true"> ↗</span></a>
          : <span>{citation.label}</span>}
      </li>)}</ul>
    </footer>}
  </article>;
}

function Chat({ session }: { session: string }) {
  const [question, setQuestion] = useState('');
  const [messages, setMessages] = useState<Message[]>([]);
  const [pending, setPending] = useState<{ requestId: number; question: string }>();
  const latest = useRef(0);
  const end = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (messages.length || pending) end.current?.scrollIntoView({ block: 'end' });
  }, [messages, pending]);

  async function send(input: string) {
    const text = input.trim();
    if (!text) return;
    const requestId = ++latest.current;
    const outgoing = { requestId, question: text };
    setQuestion('');
    setPending(outgoing);

    try {
      const response = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Release-Session': session },
        body: JSON.stringify(outgoing),
        signal: AbortSignal.timeout(45_000),
      });
      if (!response.ok) {
        if (response.status === 403) throw new Error('Your local session changed. Reload this page and try again.');
        throw new Error('The release evidence could not be loaded. Try again.');
      }
      const body = chatResponse.safeParse(await response.json());
      if (!body.success || body.data.requestId !== requestId) throw new Error('The release report could not be verified.');
      if (requestId === latest.current) setMessages((previous) => [...previous, { ...outgoing, result: body.data }]);
    } catch (cause) {
      if (requestId === latest.current) {
        const error = cause instanceof Error && [
          'Your local session changed. Reload this page and try again.', 'The release report could not be verified.',
        ].includes(cause.message) ? cause.message : 'The release evidence could not be loaded. Try again.';
        setMessages((previous) => [...previous, { ...outgoing, error }]);
      }
    } finally {
      if (requestId === latest.current) setPending(undefined);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void send(question);
  }

  return <div className="app-shell">
    <aside className="sidebar">
      <div className="brand"><Signal /><span>Release <br />Readiness</span></div>
      <div className="source-nav">
        <h2>Evidence sources</h2>
        <ul><li><span className="source-icon" aria-hidden="true">▤</span>Checklist</li>
          <li><span className="source-icon" aria-hidden="true">⌘</span>GitHub</li>
          <li><span className="source-icon" aria-hidden="true">◒</span>Linear</li></ul>
      </div>
      <div className="local-status"><span aria-hidden="true"></span> Local session</div>
    </aside>

    <main className="chat-pane" aria-label="Release readiness chat">
      <header className="chat-header">
        <h1>Demo release</h1>
        <button className="check-button" type="button" onClick={() => void send('Check readiness')}>
          <span aria-hidden="true">↻</span> Check readiness
        </button>
      </header>

      <div className="conversation" role="log" aria-label="Conversation" aria-live="polite">
        <div className="conversation-inner">
          {messages.length === 0 && !pending && <section className="welcome">
            <Signal className="welcome-signal" />
            <h2>Is this release ready?</h2>
            <p>Check the candidate commit and its linked blocker against the release checklist.</p>
            <div className="prompt-list">{prompts.map(({ label, question: prompt }) =>
              <button key={label} type="button" onClick={() => void send(prompt)}>{label}<span aria-hidden="true">↗</span></button>)}</div>
          </section>}
          {messages.map((message) => <div className="exchange" key={message.requestId}>
            <p className="question-bubble">{message.question}</p>
            {'result' in message ? <ReportCard result={message.result} /> : <div className="chat-error" role="alert">{message.error}</div>}
          </div>)}
          {pending && <div className="exchange">
            <p className="question-bubble">{pending.question}</p>
            <p className="pending" role="status"><span className="spinner" aria-hidden="true"></span> Checking release evidence…</p>
          </div>}
          <div ref={end} />
        </div>
      </div>

      <footer className="composer-wrap">
        <form className="composer" onSubmit={submit}>
          <input aria-label="Ask about release readiness" placeholder="Ask about release readiness…" value={question}
            maxLength={maxQuestionLength} onChange={(event) => setQuestion(event.target.value)} />
          <button type="submit" aria-label="Send question" disabled={!question.trim()}><span aria-hidden="true">↑</span></button>
        </form>
      </footer>
    </main>
  </div>;
}

const root = document.getElementById('root');
const session = document.querySelector<HTMLMetaElement>('meta[name="release-session"]')?.content;
if (!root || !session) throw new Error('The local chat session could not start.');
createRoot(root).render(<Chat session={session} />);
