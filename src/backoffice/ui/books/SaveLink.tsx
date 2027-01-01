import { isNative } from '../../../counter/native/platform';
import { appleDevice } from '../../../shared/apple';
import { downloadBlob } from '../../../shared/download';
import { fromB64 } from '../../../solo/backup/format';

/** A download link for a `data:` address in a browser; in the app and on an iPad or iPhone, where such a link does little, a button that saves. */
export function SaveLink({ name, href, children }: { name: string; href: string; children: string }) {
  if (!isNative() && !appleDevice()) return <a className="underline" download={name} href={href}>{children}</a>;
  const save = () => {
    const [head, data] = href.split(',');
    void downloadBlob(name, new Blob([fromB64(data!)], { type: head!.slice(5).split(';')[0] }));
  };
  return <button type="button" className="min-h-12 self-start underline" onClick={save}>{children}</button>;
}
