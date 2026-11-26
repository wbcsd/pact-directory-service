import React, { useCallback, useEffect, useState } from "react";
import * as Form from "@radix-ui/react-form";
import {
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Flex,
  Grid,
  Heading,
  Select,
  Spinner,
  Text,
} from "@radix-ui/themes";
import { ExclamationTriangleIcon, InfoCircledIcon } from "@radix-ui/react-icons";
import { fetchWithAuth } from "../utils/auth-fetch";
import { FormField, SelectField, TextField } from "./ui";
import { NodeConnection } from "./NodeConnectionsManager";
import JsonView from "./JsonView";

interface DebugPanelProps {
  /** The external node whose PACT API is called. */
  nodeId: number;
}

interface SentRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: unknown;
}

type Outcome =
  | { ok: true; durationMs: number; request: SentRequest | null; result: unknown }
  | { ok: false; durationMs: number; request: SentRequest | null; error: string };

interface CallState {
  running: boolean;
  outcome: Outcome | null;
  /** The directory itself rejected the call (access, connection state, ...). */
  failure: string | null;
}

const IDLE: CallState = { running: false, outcome: null, failure: null };

/** Posts to a debug endpoint of the selected connection and tracks the result. */
function useDebugCall(connectionId: string, action: string) {
  const [state, setState] = useState<CallState>(IDLE);

  useEffect(() => setState(IDLE), [connectionId]);

  const run = useCallback(
    async (body?: unknown) => {
      setState({ running: true, outcome: null, failure: null });
      try {
        const response = await fetchWithAuth(
          `/node-connections/${connectionId}/debug/${action}`,
          { method: "POST", body: JSON.stringify(body ?? {}) }
        );
        const payload = await response?.json();
        if (response?.ok) {
          setState({ running: false, outcome: payload as Outcome, failure: null });
        } else {
          setState({
            running: false,
            outcome: null,
            failure: payload?.message || "The request to the directory failed",
          });
        }
      } catch {
        setState({ running: false, outcome: null, failure: "The request to the directory failed" });
      }
    },
    [connectionId, action]
  );

  return [state, run] as const;
}

interface FilterValues {
  productId: string;
  companyId: string;
  geography: string;
  classification: string;
  status: string;
  validOn: string;
  validAfter: string;
  validBefore: string;
}

const NO_FILTERS: FilterValues = {
  productId: "",
  companyId: "",
  geography: "",
  classification: "",
  status: "any",
  validOn: "",
  validAfter: "",
  validBefore: "",
};

const splitList = (value: string) =>
  value
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean);

const toIsoDate = (value: string) => new Date(value).toISOString();

function toFilters(values: FilterValues) {
  const filters: Record<string, string[] | string> = {};
  for (const key of ["productId", "companyId", "geography", "classification"] as const) {
    const items = splitList(values[key]);
    if (items.length > 0) filters[key] = items;
  }
  if (values.status !== "any") filters.status = values.status;
  for (const key of ["validOn", "validAfter", "validBefore"] as const) {
    if (values[key]) filters[key] = toIsoDate(values[key]);
  }
  return filters;
}

const FiltersFields: React.FC<{
  values: FilterValues;
  onChange: (values: FilterValues) => void;
}> = ({ values, onChange }) => {
  const text = (key: keyof FilterValues, label: string, placeholder: string, tooltip: string) => (
    <FormField name={key} label={label}>
      <TextField
        value={values[key]}
        placeholder={placeholder}
        tooltip={tooltip}
        onChange={(e) => onChange({ ...values, [key]: e.target.value })}
      />
    </FormField>
  );
  const date = (key: keyof FilterValues, label: string, tooltip: string) => (
    <FormField name={key} label={label}>
      <TextField
        type="datetime-local"
        value={values[key]}
        tooltip={tooltip}
        onChange={(e) => onChange({ ...values, [key]: e.target.value })}
      />
    </FormField>
  );

  return (
    <Grid columns={{ initial: "1", md: "2" }} gap="3">
      {text("productId", "Product ID", "urn:gtin:4712345060507", "One or more product IDs, comma-separated")}
      {text("companyId", "Company ID", "urn:epc:id:sgln:4063973.00000.0", "One or more company IDs, comma-separated")}
      {text("geography", "Geography", "FR, DE", "Country, region or subdivision codes, comma-separated")}
      {text("classification", "Classification", "urn:unspsc:23153113", "Product classification URNs, comma-separated")}
      <FormField name="status" label="Status">
        <SelectField
          value={values.status}
          onValueChange={(status) => onChange({ ...values, status })}
          options={[
            { value: "any", label: "Any" },
            { value: "Active", label: "Active" },
            { value: "Deprecated", label: "Deprecated" },
          ]}
        />
      </FormField>
      {date("validOn", "Valid on", "Footprints valid on this date")}
      {date("validAfter", "Valid after", "Footprints valid after this date")}
      {date("validBefore", "Valid before", "Footprints valid before this date")}
    </Grid>
  );
};

const ResultView: React.FC<{ state: CallState }> = ({ state }) => {
  if (state.running) {
    return (
      <Flex align="center" gap="2" mt="3">
        <Spinner loading />
        <Text size="2">Calling the node...</Text>
      </Flex>
    );
  }
  if (state.failure) {
    return (
      <Callout.Root color="bronze" highContrast variant="surface" mt="3">
        <Callout.Icon>
          <ExclamationTriangleIcon />
        </Callout.Icon>
        <Callout.Text>{state.failure}</Callout.Text>
      </Callout.Root>
    );
  }
  const { outcome } = state;
  if (!outcome) return null;

  return (
    <Box mt="3">
      {outcome.request && (
        <Box mb="3">
          <Text as="p" size="2" weight="medium" mb="1">
            Request
          </Text>
          <JsonView value={outcome.request} maxHeight="16rem" />
        </Box>
      )}
      <Flex align="center" gap="2" mb="1">
        <Text size="2" weight="medium">
          Response
        </Text>
        <Badge color={outcome.ok ? "green" : "red"}>{outcome.ok ? "Success" : "Failed"}</Badge>
        <Text size="1" color="gray">{outcome.durationMs} ms</Text>
      </Flex>
      {outcome.ok ? (
        <JsonView value={outcome.result} />
      ) : (
        <Callout.Root color="bronze" highContrast variant="surface">
          <Callout.Icon>
            <ExclamationTriangleIcon />
          </Callout.Icon>
          <Callout.Text style={{ wordBreak: "break-word" }}>{outcome.error}</Callout.Text>
        </Callout.Root>
      )}
    </Box>
  );
};

const ActionCard: React.FC<{
  title: string;
  description: string;
  children: React.ReactNode;
}> = ({ title, description, children }) => (
  <Card mt="4">
    <Heading size="3">{title}</Heading>
    <Text as="p" size="2" color="gray" mb="3">
      {description}
    </Text>
    {children}
  </Card>
);

const DebugPanel: React.FC<DebugPanelProps> = ({ nodeId }) => {
  const [connections, setConnections] = useState<NodeConnection[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [connectionId, setConnectionId] = useState("");

  const [listFilters, setListFilters] = useState<FilterValues>(NO_FILTERS);
  const [limit, setLimit] = useState("");
  const [offset, setOffset] = useState("");
  const [eventFilters, setEventFilters] = useState<FilterValues>(NO_FILTERS);

  const [authState, authenticate] = useDebugCall(connectionId, "authenticate");
  const [listState, listFootprints] = useDebugCall(connectionId, "footprints");
  const [eventState, sendEvent] = useDebugCall(connectionId, "events");

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const response = await fetchWithAuth(`/nodes/${nodeId}/connections?pageSize=200`);
        if (!response?.ok) throw new Error();
        const result = await response.json();
        if (cancelled) return;
        const usable: NodeConnection[] = (result.data ?? []).filter(
          (c: NodeConnection) =>
            c.targetNodeId === nodeId && c.status === "accepted" && c.hasCredentials
        );
        setConnections(usable);
        setConnectionId((current) => current || (usable[0] ? String(usable[0].id) : ""));
      } catch {
        if (!cancelled) setLoadError("Failed to load the connections of this node.");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [nodeId]);

  const connectionLabel = (c: NodeConnection) =>
    `${c.fromNodeName ?? `Node #${c.fromNodeId}`}${
      c.fromNodeOrganizationName ? ` (${c.fromNodeOrganizationName})` : ""
    } · client ${c.clientId}`;

  const submit = (run: () => void) => (event: React.FormEvent) => {
    event.preventDefault();
    run();
  };

  if (loading) {
    return (
      <Flex align="center" gap="2">
        <Spinner loading />
        <Text size="2">Loading connections...</Text>
      </Flex>
    );
  }

  if (loadError) {
    return (
      <Callout.Root color="bronze" highContrast variant="surface">
        <Callout.Icon>
          <ExclamationTriangleIcon />
        </Callout.Icon>
        <Callout.Text>{loadError}</Callout.Text>
      </Callout.Root>
    );
  }

  if (connections.length === 0) {
    return (
      <Callout.Root variant="soft">
        <Callout.Icon>
          <InfoCircledIcon />
        </Callout.Icon>
        <Callout.Text>
          There is no outgoing connection to this node with stored credentials. Create a
          connection to it first, then use it here to try the node's PACT API.
        </Callout.Text>
      </Callout.Root>
    );
  }

  const disabled = !connectionId;

  return (
    <Box>
      <Text as="p" size="2" color="gray" mb="3">
        Call this node's PACT API using one of your connections to it. Requests are sent by the
        directory with the connection's credentials; the client secret never reaches your browser.
      </Text>

      <Text as="label" size="2" weight="medium">
        Connection
      </Text>
      <Box mt="1" maxWidth="32rem">
        <Select.Root value={connectionId} onValueChange={setConnectionId}>
          <Select.Trigger style={{ width: "100%" }} />
          <Select.Content>
            {connections.map((c) => (
              <Select.Item key={c.id} value={String(c.id)}>
                {connectionLabel(c)}
              </Select.Item>
            ))}
          </Select.Content>
        </Select.Root>
      </Box>

      <ActionCard
        title="Authenticate"
        description="Request an access token with the client credentials flow. The token is kept by the directory and reused for the calls below; only a masked preview is shown."
      >
        <Button type="button" disabled={disabled || authState.running} onClick={() => authenticate()}>
          {authState.running && <Spinner loading />} Get token
        </Button>
        <ResultView state={authState} />
      </ActionCard>

      <ActionCard
        title="List footprints"
        description="GET /3/footprints — retrieve product footprints, optionally filtered and paginated."
      >
        <Form.Root
          autoComplete="off"
          onSubmit={submit(() =>
            listFootprints({ filters: toFilters(listFilters), limit, offset })
          )}
        >
          <FiltersFields values={listFilters} onChange={setListFilters} />
          <Grid columns={{ initial: "1", md: "2" }} gap="3" mt="3">
            <FormField name="limit" label="Limit">
              <TextField
                type="number"
                value={limit}
                placeholder="e.g. 10"
                tooltip="Maximum number of footprints to return"
                onChange={(e) => setLimit(e.target.value)}
              />
            </FormField>
            <FormField name="offset" label="Offset">
              <TextField
                type="number"
                value={offset}
                placeholder="e.g. 10"
                tooltip="Number of footprints to skip"
                onChange={(e) => setOffset(e.target.value)}
              />
            </FormField>
          </Grid>
          <Flex mt="3">
            <Form.Submit asChild>
              <Button type="submit" disabled={disabled || listState.running}>
                {listState.running && <Spinner loading />} List footprints
              </Button>
            </Form.Submit>
          </Flex>
        </Form.Root>
        <ResultView state={listState} />
      </ActionCard>

      <ActionCard
        title="Events"
        description="POST /3/events — send a RequestCreated event asking the node for footprints matching the filters. This sends a real request to the node."
      >
        <Form.Root
          autoComplete="off"
          onSubmit={submit(() => sendEvent({ filters: toFilters(eventFilters) }))}
        >
          <FiltersFields values={eventFilters} onChange={setEventFilters} />
          <Flex mt="3">
            <Form.Submit asChild>
              <Button type="submit" disabled={disabled || eventState.running}>
                {eventState.running && <Spinner loading />} Send RequestCreated
              </Button>
            </Form.Submit>
          </Flex>
        </Form.Root>
        <ResultView state={eventState} />
      </ActionCard>
    </Box>
  );
};

export default DebugPanel;
