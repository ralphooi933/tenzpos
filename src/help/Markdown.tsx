// The few things a help article uses: headings, numbered and bulleted steps, paragraphs and **bold**. Built as elements,
// never as HTML text.
import type { ReactNode } from 'react';

const inline = (text: string): ReactNode[] =>
  text.split(/\*\*(.+?)\*\*/g).map((part, i) => (i % 2 ? <strong key={i} className="font-semibold text-ink">{part}</strong> : part));

export function Markdown({ text }: { text: string }) {
  const out: ReactNode[] = [];
  let items: string[] = [];
  let ordered = false;
  const flush = () => {
    if (items.length === 0) return;
    const List = ordered ? 'ol' : 'ul';
    out.push(
      <List key={out.length} className={`my-2 space-y-1.5 pl-6 ${ordered ? 'list-decimal' : 'list-disc'}`}>
        {items.map((t, i) => (
          <li key={i}>{inline(t)}</li>
        ))}
      </List>,
    );
    items = [];
  };
  for (const line of text.split('\n')) {
    const item = /^(\d+\.|-)\s+(.*)$/.exec(line);
    if (item) {
      const isOrdered = item[1] !== '-';
      if (items.length && isOrdered !== ordered) flush();
      ordered = isOrdered;
      items.push(item[2]!);
      continue;
    }
    flush();
    if (line.startsWith('## ')) out.push(<h3 key={out.length} className="mb-1 mt-4 text-base font-bold text-ink">{inline(line.slice(3))}</h3>);
    else if (line.trim()) out.push(<p key={out.length} className="my-2">{inline(line)}</p>);
  }
  flush();
  return <div className="text-ink-2">{out}</div>;
}
