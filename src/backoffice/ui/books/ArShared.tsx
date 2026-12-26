import type { ReactNode } from 'react';
import { isNative } from '../../../counter/native/platform';
import { printSystemPage } from '../../../counter/native/systemPrint';
import { printInBrowser } from '../../../counter/native/webPrint';
import { shareBlob } from '../../../shared/download';
import { Button, errorBoxClass } from '../../../ui';
import { fileName } from '../../services/arDocuments';
import { downloadBlob, type Download } from '../download';
import { useAction as useOneAction } from './moneyCommon';

/** moneyCommon's useAction, with the failure already drawn as an alert. */
export function useAction() {
  const action = useOneAction();
  const alert: ReactNode = action.error ? <p role="alert" className={errorBoxClass}>{action.error}</p> : null;
  return { ...action, alert };
}

export interface Paper { print(html: string, title: string): Promise<void>; share(html: string, title: string): Promise<void> }

/** Printing goes to the system's print screen (or the browser's); sharing is a file the owner sends by themselves. */
export function paper(download: Download = downloadBlob): Paper {
  return {
    async print(html, title) {
      const job = { html, name: fileName(title), paper: 'a4' as const };
      await (isNative() ? printSystemPage(job) : printInBrowser(job));
    },
    async share(html, title) {
      const blob = new Blob([html], { type: 'text/html' });
      await (isNative() ? shareBlob(fileName(title), blob) : download(fileName(title), blob));
    },
  };
}

export function PaperButtons({ html, title, output }: { html: () => string; title: string; output: Paper }) {
  const action = useAction();
  return (
    <>
      <div className="flex flex-wrap gap-2">
        <Button size="lg" disabled={action.busy} onClick={() => void action.run(() => output.print(html(), title))}>Print or save as PDF</Button>
        <Button size="lg" disabled={action.busy} onClick={() => void action.run(() => output.share(html(), title))}>Save or share the file</Button>
      </div>
      {action.alert}
    </>
  );
}

export function Back({ label, onClick }: { label: string; onClick(): void }) {
  return (
    <Button variant="ghost" className="self-start" onClick={onClick}>
      &larr; {label}
    </Button>
  );
}

export const newRequestId = (): string => crypto.randomUUID();
