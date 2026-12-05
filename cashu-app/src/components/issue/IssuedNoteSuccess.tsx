import React, { useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { CheckCircle, ChevronLeft, ChevronRight, Loader2, Printer } from 'lucide-react';
import { PageHeader } from '../shared/PageHeader';
import { getBatchSheetPdfs, type IssuedNotePayload } from '../../services/noteNativeAdapter';

interface IssuedNoteSuccessProps {
  issuedNote: IssuedNotePayload;
  issuedNotes?: IssuedNotePayload[];
  error: string;
  onError: (err: string) => void;
}

export const IssuedNoteSuccess: React.FC<IssuedNoteSuccessProps> = ({
  issuedNote,
  issuedNotes,
  error,
  onError,
}) => {
  const notes = issuedNotes && issuedNotes.length > 0 ? issuedNotes : [issuedNote];
  const isBatch = notes.length > 1;
  const [activeIndex, setActiveIndex] = useState(0);
  const [sheetFormat, setSheetFormat] = useState<'a4' | 'letter'>('a4');
  const [saving, setSaving] = useState(false);
  const [saveSuccess, setSaveSuccess] = useState('');

  const activeNote = notes[activeIndex] ?? issuedNote;
  const faceValue = activeNote.face_value ?? activeNote.sats ?? 0;

  const handleSave = async () => {
    setSaving(true);
    onError('');
    try {
      const { save } = await import('@tauri-apps/plugin-dialog');
      const { writeFile } = await import('@tauri-apps/plugin-fs');

      if (isBatch) {
        const bins = notes.map((n) => n.bin_b64).filter((b): b is string => Boolean(b));
        const sheetPdfs = await getBatchSheetPdfs(bins, sheetFormat);
        const filename = `bitnotes-sheet-${notes.length}x${faceValue}-sats-${sheetFormat}.pdf`;
        const savePath = await save({
          title: 'Save Print Sheet PDF',
          defaultPath: filename,
          filters: [{ name: 'PDF Document', extensions: ['pdf'] }],
        });

        if (!savePath) {
          setSaving(false);
          return;
        }

        if (sheetPdfs.length === 1) {
          await writeFile(savePath, new Uint8Array(sheetPdfs[0]));
          setSaveSuccess(`Saved ${notes.length}-note print sheet (${sheetFormat.toUpperCase()})!`);
        } else {
          const base = savePath.replace(/\.pdf$/i, '');
          for (let i = 0; i < sheetPdfs.length; i += 1) {
            const pagePath = `${base}-page-${i + 1}.pdf`;
            await writeFile(pagePath, new Uint8Array(sheetPdfs[i]));
          }
          setSaveSuccess(
            `Saved ${sheetPdfs.length} print sheet PDFs (${notes.length} notes, ${sheetFormat.toUpperCase()})!`,
          );
        }

        try {
          const { openPath } = await import('@tauri-apps/plugin-opener');
          await openPath(sheetPdfs.length === 1 ? savePath : `${savePath.replace(/\.pdf$/i, '')}-page-1.pdf`);
        } catch {
          // ignore opener errors on platforms without default PDF viewer
        }
      } else {
        const filename = `note-${faceValue}-sats-${activeNote.serial ?? 'note'}.pdf`;
        const savePath = await save({
          title: 'Save Note PDF',
          defaultPath: filename,
          filters: [{ name: 'PDF Document', extensions: ['pdf'] }],
        });

        if (savePath) {
          const pdfBytes = await invoke<number[]>('get_pdf_from_bin', { binB64: activeNote.bin_b64 });
          await writeFile(savePath, new Uint8Array(pdfBytes));
          setSaveSuccess('Successfully saved note!');

          try {
            const { openPath } = await import('@tauri-apps/plugin-opener');
            await openPath(savePath);
          } catch {
            // ignore opener errors
          }
        } else {
          setSaving(false);
          return;
        }
      }
    } catch (e: unknown) {
      onError(`Failed to save PDF: ${e}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <main className="flex-grow w-full max-w-[1200px] mx-auto px-container-padding md:px-10 py-6">
      <PageHeader title={isBatch ? `${notes.length} Notes Created` : 'Note Created'} />
      <div className="w-full max-w-2xl mx-auto text-center mb-8 mt-4 flex flex-col items-center">
        <div className="w-20 h-20 bg-emerald-500/10 rounded-full flex items-center justify-center mb-6 shadow-[0_0_30px_rgba(16,185,129,0.2)]">
          <CheckCircle className="w-12 h-12 text-emerald-400" />
        </div>
        <h3 className="text-headline-md font-headline-md text-on-surface">
          {isBatch ? `${notes.length} Notes Issued!` : 'Note Issued!'}
        </h3>
        <p className="text-on-surface-variant text-lg">
          {isBatch ? (
            <>
              Total: <span className="text-emerald-400 font-bold">₿{(faceValue * notes.length).toLocaleString()}</span>{' '}
              ({notes.length} × ₿{faceValue.toLocaleString()})
            </>
          ) : (
            <>
              Face value: <span className="text-emerald-400 font-bold">₿{faceValue.toLocaleString()}</span>
            </>
          )}
        </p>
      </div>

      <div className="w-full max-w-2xl mx-auto bg-surface-container-high rounded-xl p-5 sm:p-8 relative overflow-hidden shadow-[inset_0_1px_0_rgba(255,255,255,0.1)] border border-outline-variant/30 flex flex-col space-y-5 sm:space-y-6">
        <div className="noise-overlay"></div>
        <div className="relative z-10 flex flex-col space-y-5 sm:space-y-6 w-full items-center h-full">
          <div className="w-full flex items-center justify-between gap-3">
            <div className="min-w-0 flex flex-col gap-0.5">
              <span className="font-label-caps text-label-caps text-on-surface-variant tracking-widest">
                {isBatch ? `NOTE ${activeIndex + 1} OF ${notes.length}` : 'YOUR PHYSICAL NOTE'}
              </span>
              {isBatch && activeNote.serial && (
                <span className="font-mono text-xs text-on-surface-variant/80 tracking-wider whitespace-nowrap truncate">
                  {activeNote.serial}
                </span>
              )}
            </div>
            {isBatch && (
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => setActiveIndex((i) => Math.max(0, i - 1))}
                  disabled={activeIndex === 0}
                  aria-label="Previous note"
                  className="p-1.5 rounded-lg bg-surface-container-highest text-on-surface border border-outline-variant/30 disabled:opacity-40 cursor-pointer"
                >
                  <ChevronLeft size={15} />
                </button>
                <button
                  type="button"
                  onClick={() => setActiveIndex((i) => Math.min(notes.length - 1, i + 1))}
                  disabled={activeIndex === notes.length - 1}
                  aria-label="Next note"
                  className="p-1.5 rounded-lg bg-surface-container-highest text-on-surface border border-outline-variant/30 disabled:opacity-40 cursor-pointer"
                >
                  <ChevronRight size={15} />
                </button>
              </div>
            )}
          </div>

          <div className="bg-white p-3 rounded-xl inline-block shadow-[0_10px_40px_rgba(0,0,0,0.5)] w-full flex justify-center max-w-[500px]">
            <img
              src={`data:image/svg+xml;base64,${activeNote.svg_b64}`}
              alt={`Physical Note ${activeNote.serial ?? ''}`}
              className="w-full h-auto"
            />
          </div>

          {isBatch && (
            <div className="w-full flex flex-wrap items-center justify-between gap-2 px-1">
              <span className="text-xs font-bold text-on-surface-variant">Print Sheet Size</span>
              <div className="inline-flex shrink-0 rounded-xl bg-surface-container-lowest p-1 border border-outline-variant/30">
                <button
                  type="button"
                  onClick={() => setSheetFormat('a4')}
                  className={`px-3 py-1 rounded-lg text-xs font-bold cursor-pointer ${
                    sheetFormat === 'a4' ? 'bg-primary text-on-primary' : 'text-on-surface-variant'
                  }`}
                >
                  A4
                </button>
                <button
                  type="button"
                  onClick={() => setSheetFormat('letter')}
                  className={`px-3 py-1 rounded-lg text-xs font-bold cursor-pointer ${
                    sheetFormat === 'letter' ? 'bg-primary text-on-primary' : 'text-on-surface-variant'
                  }`}
                >
                  US Letter
                </button>
              </div>
            </div>
          )}

          <div className="w-full mt-1 flex-grow flex flex-col justify-end">
            {saveSuccess ? (
              <div className="w-full bg-emerald-500/10 text-emerald-400 font-bold px-4 py-3.5 rounded-2xl text-sm sm:text-base text-center border border-emerald-500/20 shadow-inner">
                {saveSuccess}
              </div>
            ) : (
              <button
                onClick={handleSave}
                disabled={saving}
                className="w-full btn-gradient text-on-primary font-extrabold px-5 py-3.5 sm:py-4 rounded-2xl text-[15px] sm:text-[16px] flex items-center justify-center gap-2 disabled:opacity-50 shadow-lg hover:opacity-90 active:scale-[0.98] transition-all cursor-pointer"
              >
                {saving ? (
                  <Loader2 className="animate-spin w-5 h-5 shrink-0" />
                ) : isBatch ? (
                  <>
                    <Printer size={18} className="shrink-0" />
                    <span className="leading-snug text-center">Save Print Sheet PDF</span>
                  </>
                ) : (
                  'Save Note as PDF'
                )}
              </button>
            )}
            {error && (
              <div className="text-error text-sm mt-4 text-center bg-error/10 p-3 rounded-lg border border-error/20">
                {error}
              </div>
            )}
          </div>
        </div>
      </div>
    </main>
  );
};
