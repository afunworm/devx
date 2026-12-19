import React from "react";
import { Text, Transform } from "ink";
import { osc8 } from "../format.js";
import { useTheme } from "./theme.js";

/** Clickable text (OSC 8 hyperlink). */
export function Link({ url, children }: { url: string; children: string }) {
  const { link } = useTheme();
  return (
    <Transform transform={(line) => osc8(url, line)}>
      <Text color={link} underline>
        {children}
      </Text>
    </Transform>
  );
}
