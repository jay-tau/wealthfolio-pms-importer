import { useState, type DragEvent } from 'react';

// The drop zone. Step 1 only shows it: dropped files aren't read yet.
export function ImportPage() {
  const [hover, setHover] = useState(false);
  const stop = (event: DragEvent) => {
    event.preventDefault();
    event.stopPropagation();
  };
  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-4 p-6">
      <h1 className="text-2xl font-semibold">PMS Importer</h1>
      <div
        role="region"
        aria-label="Drop zone"
        className={`flex min-h-48 items-center justify-center rounded-lg border-2 border-dashed p-8 text-center ${
          hover ? 'border-primary bg-muted' : 'border-muted-foreground/40'
        }`}
        onDragEnter={(event) => {
          stop(event);
          setHover(true);
        }}
        onDragOver={stop}
        onDragLeave={(event) => {
          stop(event);
          setHover(false);
        }}
        onDrop={(event) => {
          stop(event);
          setHover(false);
        }}
      >
        <p className="text-muted-foreground">Drop your PMS report CSVs here</p>
      </div>
    </div>
  );
}
