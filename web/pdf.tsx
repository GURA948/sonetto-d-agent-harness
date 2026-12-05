import * as React from 'react';

type LoadingTask = {
  promise: Promise<PdfDocument>;
  onPassword: (() => void) | null;
  destroy(): Promise<void>;
};
type PdfDocument = { numPages: number; getPage(number: number): Promise<PdfPage> };
type PdfPage = {
  getViewport(options: { scale: number }): { width: number; height: number };
  render(options: { canvas: HTMLCanvasElement; viewport: { width: number; height: number }; annotationMode: number; background: string }): RenderTask;
  getTextContent(): Promise<{ items: ({ str: string; hasEOL?: boolean } | object)[] }>;
};
type RenderTask = { promise: Promise<void>; cancel(): void };
type PdfModule = {
  GlobalWorkerOptions: { workerSrc: string };
  AnnotationMode: { DISABLE: number };
  getDocument(options: {
    url: string; cMapUrl: string; standardFontDataUrl: string; useWasm: boolean; enableXfa: boolean;
    disableWorkerRendering: boolean; useSystemFonts: boolean; maxImageSize: number; stopAtErrors: boolean;
  }): LoadingTask;
};
const pdfModuleUrl = '/assets/pdf.mjs';
const pdfAssetPath = '/assets/pdf/';
const timeoutMs = 8000;

type PageView = { number: number; text: string };

export function PdfPreview({ url, name }: { url: string; name: string }) {
  const [loaded, setLoaded] = React.useState<{ doc: PdfDocument; annotationMode: number } | null>(null);
  const [number, setNumber] = React.useState(1);
  const [pageView, setPageView] = React.useState<PageView | null>(null);
  const [error, setError] = React.useState('');
  const canvasRef = React.useRef<HTMLCanvasElement>(null);

  React.useEffect(() => {
    let disposed = false;
    let task: LoadingTask | undefined;
    const fail = (message: string) => {
      if (disposed) return;
      setError(message);
      disposed = true;
      if (task) void task.destroy().catch(() => {});
    };
    const timer = setTimeout(() => fail('这份 PDF 暂时无法在这里预览。仍可以下载同版原件。'), timeoutMs);
    async function open() {
      try {
        const pdf = await import(pdfModuleUrl) as PdfModule;
        if (disposed) return;
        pdf.GlobalWorkerOptions.workerSrc = `${pdfAssetPath}worker.mjs`;
        task = pdf.getDocument({
          url, cMapUrl: `${pdfAssetPath}cmaps/`, standardFontDataUrl: `${pdfAssetPath}standard_fonts/`,
          useWasm: false, enableXfa: false, disableWorkerRendering: true, useSystemFonts: true,
          maxImageSize: 12_000_000, stopAtErrors: true,
        });
        task.onPassword = () => fail('这份 PDF 需要密码。请下载同版原件后打开。');
        const doc = await task.promise;
        if (!disposed) setLoaded({ doc, annotationMode: pdf.AnnotationMode.DISABLE });
      } catch {
        fail('这份 PDF 暂时无法在这里预览。仍可以下载同版原件。');
      } finally {
        clearTimeout(timer);
      }
    }
    if (!canvasRef.current?.getContext?.('2d')) {
      clearTimeout(timer);
      fail('当前浏览器无法显示 PDF 预览。仍可以下载同版原件。');
    } else void open();
    return () => {
      clearTimeout(timer);
      if (!disposed && task) void task.destroy().catch(() => {});
      disposed = true;
    };
  }, [url]);

  React.useEffect(() => {
    const canvas = canvasRef.current;
    if (!loaded || !canvas) return;
    let disposed = false;
    let render: RenderTask | undefined;
    const timer = setTimeout(() => {
      if (disposed) return;
      disposed = true;
      render?.cancel();
      setError('这一页暂时无法显示。仍可以下载同版原件。');
    }, timeoutMs);
    async function draw(target: HTMLCanvasElement, loadedDocument: NonNullable<typeof loaded>) {
      try {
        const page = await loadedDocument.doc.getPage(number);
        if (disposed) return;
        const size = page.getViewport({ scale: 1 });
        const scale = Math.min(1.8, 1400 / Math.max(size.width, size.height));
        const viewport = page.getViewport({ scale });
        target.width = Math.max(1, Math.ceil(viewport.width));
        target.height = Math.max(1, Math.ceil(viewport.height));
        render = page.render({ canvas: target, viewport, annotationMode: loadedDocument.annotationMode, background: '#fff' });
        await render.promise;
        if (!disposed) setPageView({ number, text: '' });
        clearTimeout(timer);
        const content = await page.getTextContent().catch(() => null);
        if (disposed || !content) return;
        const text = content.items.map((item) => 'str' in item && typeof item.str === 'string'
          ? item.str + ('hasEOL' in item && item.hasEOL ? '\n' : ' ') : '').join('').trim();
        if (text) setPageView({ number, text });
      } catch {
        if (!disposed) setError('这一页暂时无法显示。仍可以下载同版原件。');
      } finally {
        clearTimeout(timer);
      }
    }
    void draw(canvas, loaded);
    return () => { disposed = true; clearTimeout(timer); render?.cancel(); };
  }, [loaded, number]);

  const showing = pageView?.number === number && !error;
  function selectPage(page: number) {
    if (!loaded || page < 1 || page > loaded.doc.numPages) return;
    setError('');
    setNumber(page);
  }
  return <div className="pdf-preview">
    {error ? <p className="pdf-fallback" role="status">{error}</p> : !showing && <p role="status">正在打开 PDF 第 {number} 页…</p>}
    <canvas ref={canvasRef} hidden={!showing} role="img" aria-label={`${name} 第 ${number} 页`} />
    {loaded && loaded.doc.numPages > 1 && <div className="pdf-pages">
      <button className="text-button" aria-disabled={number === 1} onClick={() => selectPage(number - 1)}>上一页</button>
      <span role="status">第 {number} / {loaded.doc.numPages} 页</span>
      <button className="text-button" aria-disabled={number === loaded.doc.numPages} onClick={() => selectPage(number + 1)}>下一页</button>
    </div>}
    {showing && pageView?.text && <details className="pdf-text"><summary>本页文字</summary><p>{pageView.text}</p></details>}
  </div>;
}
