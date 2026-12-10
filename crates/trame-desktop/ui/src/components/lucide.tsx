import { createElement, forwardRef, type ComponentPropsWithoutRef } from "react";

type IconNode = [string, Record<string, string | number>][];
type IconProps = ComponentPropsWithoutRef<"svg"> & {
  iconNode: IconNode;
  size?: string | number;
  color?: string;
  absoluteStrokeWidth?: boolean;
};

function positiveNumber(value: string | number | undefined, fallback: number): number {
  const number = typeof value === "string" ? Number(value.replace(/px$/, "")) : value;
  return typeof number === "number" && Number.isFinite(number) && number >= 0 ? number : fallback;
}

export default forwardRef<SVGSVGElement, IconProps>(function Icon(
  {
    iconNode,
    size = 24,
    color = "currentColor",
    strokeWidth = 2,
    absoluteStrokeWidth = false,
    className = "",
    width,
    height,
    children,
    ...props
  },
  ref,
) {
  const iconSize = positiveNumber(size, 24);
  const classes = className.split(/\s+/).filter((name) => name && !name.startsWith("lucide-"));
  return createElement("svg", {
    ...props,
    ref,
    className: classes.join(" "),
    width: positiveNumber(width, iconSize),
    height: positiveNumber(height, iconSize),
    icon: {
      paths: iconNode,
      size: iconSize,
      strokeWidth: positiveNumber(strokeWidth, 2),
      color,
      absoluteStrokeWidth,
    },
  });
});
