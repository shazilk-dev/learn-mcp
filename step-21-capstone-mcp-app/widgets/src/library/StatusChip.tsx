import { STATUS_LABEL } from "../shared/format";
import type { StockStatus } from "../shared/types";

// A stock status as a small chip. The word is always there (Out, Low, Slow, OK),
// so the meaning never depends on colour alone (phones in sunlight, colour blindness).
export function StatusChip({ status }: { status: StockStatus }) {
  return <span className={`chip ${status}`}>{STATUS_LABEL[status]}</span>;
}
