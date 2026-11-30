import { cva, type VariantProps } from "class-variance-authority";
import type { ComponentProps } from "react";

// Local shadcn/ui button recipe with native button semantics.
const buttonVariants = cva(
  "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-md border px-3 py-1.5 text-sm font-medium transition-colors disabled:pointer-events-none disabled:opacity-45",
  {
    variants: {
      variant: {
        primary:
          "border-emerald-400 bg-emerald-400 text-emerald-950 hover:bg-emerald-300",
        outline:
          "border-[#333945] bg-[#1a1d24] text-[#e4e8ef] hover:bg-[#282e39]",
        danger:
          "border-rose-900 bg-rose-950/35 text-rose-200 hover:bg-rose-950",
        ghost:
          "border-transparent text-[#a8b0bf] hover:bg-[#1d222a] hover:text-white",
      },
    },
    defaultVariants: { variant: "outline" },
  },
);

export function Button({
  variant,
  className,
  type = "button",
  ...props
}: ComponentProps<"button"> & VariantProps<typeof buttonVariants>) {
  return (
    <button
      data-slot="button"
      type={type}
      className={buttonVariants({ variant, className })}
      {...props}
    />
  );
}
