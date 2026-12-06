import { forwardRef, createElement } from "react";

/** StyleTwoStroke icon renderer — props: icon (path data), size, strokeWidth, color... */
export const HugeiconsIcon = forwardRef(function HugeiconsIcon(
  {
    color = "currentColor",
    size = 24,
    strokeWidth,
    absoluteStrokeWidth = false,
    className = "",
    altIcon,
    showAlt = false,
    icon,
    primaryColor,
    secondaryColor,
    disableSecondaryOpacity = false,
    ...rest
  },
  ref
) {
  const resolvedStrokeWidth =
    strokeWidth !== undefined
      ? absoluteStrokeWidth
        ? (24 * Number(strokeWidth)) / Number(size)
        : strokeWidth
      : undefined;
  const strokeProps =
    resolvedStrokeWidth !== undefined
      ? { strokeWidth: resolvedStrokeWidth, stroke: "currentColor" }
      : {};
  const svgProps = {
    ref,
    xmlns: "http://www.w3.org/2000/svg",
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    fill: "none",
    color: primaryColor || color,
    className,
    ...strokeProps,
    ...rest,
  };
  const children = [...(showAlt && altIcon ? altIcon : icon)]
    .sort(([, a], [, b]) => {
      const aHas = a.opacity !== undefined;
      return b.opacity !== undefined ? 1 : aHas ? -1 : 0;
    })
    .map(([tag, props]) => {
      const hasOpacity = props.opacity !== undefined;
      const opacity =
        hasOpacity && !disableSecondaryOpacity ? props.opacity : undefined;
      const secondaryProps = secondaryColor
        ? {
            ...(props.stroke !== undefined
              ? { stroke: hasOpacity ? secondaryColor : primaryColor || color }
              : { fill: hasOpacity ? secondaryColor : primaryColor || color }),
          }
        : {};
      return createElement(tag, {
        ...props,
        ...strokeProps,
        ...secondaryProps,
        opacity,
        key: props.key,
      });
    });
  return createElement("svg", svgProps, children);
});
