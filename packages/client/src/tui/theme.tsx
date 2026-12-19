import React, { createContext, useContext } from "react";
import { Text, type TextProps } from "ink";
import { splitCommands } from "../format.js";
import { DEFAULT_THEME, THEMES, type Theme } from "../themes.js";

export const ThemeContext = createContext<Theme>(THEMES[DEFAULT_THEME]!);
export const useTheme = () => useContext(ThemeContext);

/** Secondary text: the theme's dim color, or the terminal's dim style. */
export function Dim(props: TextProps) {
  const { dim } = useTheme();
  return <Text {...(dim ? { color: dim } : { dimColor: true })} {...props} />;
}

/** A hint whose /commands stand out in the accent color. */
export function Hint({ children, plugins }: { children: string; plugins?: readonly string[] }) {
  const { accent } = useTheme();
  return (
    <>
      {splitCommands(children, plugins).map((p, i) =>
        p.command ? (
          <Text key={i} color={accent} bold>
            {p.text}
          </Text>
        ) : (
          <Text key={i}>{p.text}</Text>
        ),
      )}
    </>
  );
}
