// The progress bar of a background job (the report screen and the dashboard).
export function Progress({ value, stopped = false, label }: { value: number; stopped?: boolean; label: string }) {
  return (
    <div className="bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={value} aria-label={label}>
      <div className={`fill${stopped ? " stopped" : ""}`} style={{ width: `${value}%` }} />
    </div>
  );
}
