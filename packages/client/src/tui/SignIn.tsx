// Signing in to a server, where the conversation would be. The input at the bottom asks the questions (App.tsx).
import React from "react";
import { Box, Text } from "ink";
import type { SignInFlow } from "../signin.js";
import { Dim, useTheme } from "./theme.js";

export function SignIn({ flow, width, height, canLeave }: { flow: SignInFlow; width: number; height: number; canLeave: boolean }) {
  const theme = useTheme();
  const lines = flow.lines(width - 2, height - 2);
  return (
    <Box flexDirection="column" width={width} height={height}>
      <Text bold color={theme.title} wrap="truncate">
        /dev/x
      </Text>
      <Box height={1} />
      {lines.slice(0, Math.max(1, height - 3)).map((l, i) => (
        <Text key={i} wrap={/[▀▄█]/.test(l) ? "truncate" : "wrap"} color={l.startsWith("✗") ? theme.error : l.startsWith("⚠") ? theme.warn : theme.text}>
          {l || " "}
        </Text>
      ))}
      <Box flexGrow={1} />
      <Dim>{flow.step === "setting" ? "" : canLeave ? "Esc: back to the chat" : "Ctrl+C: quit"}</Dim>
    </Box>
  );
}
