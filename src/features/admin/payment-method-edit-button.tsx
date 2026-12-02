import { Pencil } from "lucide-react";
import { AdminButton } from "./admin-button";
export function PaymentMethodEditButton({
  onClick,
  disabled = false,
}: {
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <AdminButton
      type="button"
      variant="ghost"
      size="icon"
      className="pointer-events-auto shrink-0"
      aria-label="결제 방식 수정"
      title="결제 방식 수정"
      disabled={disabled}
      onClick={onClick}
    >
      <Pencil className="size-4" />
    </AdminButton>
  );
}
