import React, { useState } from "react";
import { Highlight, themes } from "prism-react-renderer";
import { Box, IconButton, useThemeContext } from "@radix-ui/themes";
import { CheckIcon, CopyIcon } from "@radix-ui/react-icons";

interface JsonViewProps {
  value: unknown;
  maxHeight?: string;
}

const JsonView: React.FC<JsonViewProps> = ({ value, maxHeight = "28rem" }) => {
  const { appearance } = useThemeContext();
  const [copied, setCopied] = useState(false);
  const json = JSON.stringify(value, null, 2) ?? "";

  const copy = async () => {
    await navigator.clipboard.writeText(json);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <Box position="relative">
      <IconButton
        type="button"
        size="1"
        variant="soft"
        color="gray"
        aria-label="Copy JSON"
        onClick={copy}
        style={{ position: "absolute", top: 8, right: 8, zIndex: 1 }}
      >
        {copied ? <CheckIcon /> : <CopyIcon />}
      </IconButton>
      <Highlight
        theme={appearance === "dark" ? themes.vsDark : themes.github}
        code={json}
        language="json"
      >
        {({ style, tokens, getLineProps, getTokenProps }) => (
          <pre
            style={{
              ...style,
              margin: 0,
              padding: "12px 40px 12px 12px",
              borderRadius: "var(--radius-2)",
              border: "1px solid var(--gray-a5)",
              fontSize: "0.8rem",
              maxHeight,
              overflow: "auto",
            }}
          >
            {tokens.map((line, i) => (
              <div key={i} {...getLineProps({ line })}>
                {line.map((token, key) => (
                  <span key={key} {...getTokenProps({ token })} />
                ))}
              </div>
            ))}
          </pre>
        )}
      </Highlight>
    </Box>
  );
};

export default JsonView;
