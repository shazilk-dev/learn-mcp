// A message in place of the widget's data: waiting, an error from the tool, or no data.
export function Notice({ text, isError = false, live = true }: { text: string; isError?: boolean; live?: boolean }) {
  // role=alert makes screen readers say an error at once; role=status waits politely.
  return (
    <div className={`notice${isError ? " error" : ""}`} role={isError ? "alert" : live ? "status" : undefined}>
      {text}
    </div>
  );
}
