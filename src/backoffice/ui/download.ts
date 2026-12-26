/**
 * Hands a file to the person: a download in a browser, a saved or shared file in the app. Screens take this as a prop so
 * tests can record it instead. `false` means the file was not saved.
 */
export type Download = (name: string, blob: Blob) => unknown;

export { downloadBlob } from '../../shared/download';
