import React, { useState, useEffect, useCallback, useRef } from "react";
import * as Form from "@radix-ui/react-form";
import {
  Box,
  Button,
  Callout,
  Flex,
  Spinner,
  Text,
  Tooltip,
  Select,
} from "@radix-ui/themes";
import {
  ExclamationTriangleIcon,
  InfoCircledIcon,
  CheckIcon,
  Link2Icon,
} from "@radix-ui/react-icons";
import { fetchWithAuth } from "../utils/auth-fetch";
import { useAuth } from "../contexts/AuthContext";
import { useNavigate } from "react-router-dom";
import { FormField, TextField } from "./ui";
import "./NodeForm.css";

interface Node {
  id: number;
  name: string;
  organizationId: number;
  organizationName: string;
  type: 'internal' | 'external';
  isDiscoverable?: boolean;
}

interface CreateInvitationData {
  fromNodeId: number;
  targetNodeId: number;
  message?: string;
  /** Only used when the target node is external — issued by that node's operator. */
  clientId?: string;
  clientSecret?: string;
}

interface CreateNodeConnectionFormProps {
  /** When provided, locks the "From Node" to this node ID. */
  fromNodeId?: number;
  /** When provided, locks the "Target Node" to this node ID (e.g. a discoverable cross-org node). */
  targetNodeId?: number;
  /** Display name for the locked target node. */
  targetNodeName?: string;
  /** Called when the user clicks Cancel or Close. */
  onCancel?: () => void;
}

const CreateNodeConnectionForm: React.FC<CreateNodeConnectionFormProps> = ({
  fromNodeId: lockedFromNodeId,
  targetNodeId: lockedTargetNodeId,
  targetNodeName: lockedTargetNodeName,
  onCancel,
}) => {
  const { profileData } = useAuth();
  const navigate = useNavigate();
  const [availableNodes, setAvailableNodes] = useState<Node[]>([]);
  const [connectedNodeIds, setConnectedNodeIds] = useState<Set<number>>(new Set());
  const [loading, setLoading] = useState(true);
  const [targetNode, setTargetNode] = useState<Node | null>(null);
  const [formData, setFormData] = useState<CreateInvitationData>({
    fromNodeId: lockedFromNodeId ?? 0,
    targetNodeId: lockedTargetNodeId ?? 0,
    message: "",
    clientId: "",
    clientSecret: "",
  });
  const [status, setStatus] = useState<null | "success" | "error">(null);
  const [errorMessage, setErrorMessage] = useState("");
  const [creating, setCreating] = useState(false);
  const fromNodeWrapperRef = useRef<HTMLDivElement>(null);
  const targetNodeWrapperRef = useRef<HTMLDivElement>(null);
  const [fromNodeContentWidth, setFromNodeContentWidth] = useState<number>(0);
  const [targetNodeContentWidth, setTargetNodeContentWidth] = useState<number>(0);
  const [targetNodeSelectValue, setTargetNodeSelectValue] = useState<string | undefined>(
    lockedTargetNodeId ? `net:${lockedTargetNodeId}` : undefined
  );

  // Fetch available nodes
  const fetchNodes = useCallback(async () => {
    if (!profileData?.organizationId) {
      setErrorMessage("Organization information not available");
      setStatus("error");
      setLoading(false);
      return;
    }

    try {
      setLoading(true);
      
      // Fetch nodes from the current user's organization
      const nodesResponse = await fetchWithAuth(
        `/organizations/${profileData.organizationId}/nodes?pageSize=100`
      );
      if (!nodesResponse || !nodesResponse.ok) {
        throw new Error("Failed to fetch available nodes");
      }
      const nodesResult = await nodesResponse.json();
      const ownNodes: Node[] = nodesResult.data || [];

      // Fetch discoverable nodes from other organizations
      const discoverableResponse = await fetchWithAuth(`/nodes/discoverable?pageSize=100`);
      let discoverableNodes: Node[] = [];
      if (discoverableResponse?.ok) {
        const discoverableResult = await discoverableResponse.json();
        discoverableNodes = (discoverableResult.data ?? []).map((n: Node) => ({
          ...n,
          isDiscoverable: true,
        }));
      }

      setAvailableNodes([...ownNodes, ...discoverableNodes]);

      // Fetch existing connections to mark already-connected nodes
      if (lockedFromNodeId) {
        const connectionsResponse = await fetchWithAuth(
          `/nodes/${lockedFromNodeId}/connections?pageSize=200`
        );
        if (connectionsResponse?.ok) {
          const connectionsResult = await connectionsResponse.json();
          const ids = new Set<number>(
            (connectionsResult.data ?? []).map(
              (c: { fromNodeId: number; targetNodeId: number }) => c.targetNodeId
            )
          );
          ids.delete(lockedFromNodeId);
          setConnectedNodeIds(ids);
        }
      }

      setLoading(false);
    } catch (error) {
      console.error("Error fetching nodes:", error);
      setErrorMessage("Failed to load nodes. Please try again.");
      setStatus("error");
      setLoading(false);
    }
  }, [profileData, lockedFromNodeId]);

  useEffect(() => {
    if (profileData) {
      fetchNodes();
    }
  }, [profileData, fetchNodes]);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();

    if (!formData.fromNodeId) {
      setErrorMessage("Please select a source node");
      setStatus("error");
      return;
    }

    if (!formData.targetNodeId) {
      setErrorMessage("Please select a target node");
      setStatus("error");
      return;
    }

    if (formData.fromNodeId === formData.targetNodeId) {
      setErrorMessage("Source and target nodes must be different");
      setStatus("error");
      return;
    }

    // An external node issues its own credentials — the directory cannot generate them.
    if (isExternalTarget && (!formData.clientId?.trim() || !formData.clientSecret?.trim())) {
      setErrorMessage(
        "Enter the client ID and client secret issued to you by the external node's operator"
      );
      setStatus("error");
      return;
    }

    try {
      setCreating(true);
      setStatus(null);
      setErrorMessage("");

      const dataToSend: {
        targetNodeId: number;
        message?: string;
        clientId?: string;
        clientSecret?: string;
      } = {
        targetNodeId: formData.targetNodeId,
      };

      if (formData.message && formData.message.trim() && !isExternalTarget) {
        dataToSend.message = formData.message.trim();
      }

      if (isExternalTarget) {
        dataToSend.clientId = formData.clientId?.trim();
        dataToSend.clientSecret = formData.clientSecret?.trim();
      }

      const response = await fetchWithAuth(
        `/nodes/${formData.fromNodeId}/invitations`,
        {
          method: "POST",
          body: JSON.stringify(dataToSend),
        }
      );

      setCreating(false);

      if (response!.ok) {
        await response!.json();
        setStatus("success");
      } else {
        const errorResponse = await response!.json();
        setErrorMessage(
          errorResponse.message ||
            (isExternalTarget ? "Failed to create connection" : "Failed to create connection invitation")
        );
        setStatus("error");
      }
    } catch (error) {
      setStatus("error");
      setErrorMessage(
        isExternalTarget
          ? "An error occurred while creating the connection"
          : "An error occurred while creating the invitation"
      );
      console.error("An error occurred:", error);
      setCreating(false);
    }
  };

  const handleMessageChange = (event: React.ChangeEvent<HTMLTextAreaElement>) => {
    setFormData((prevData) => ({ ...prevData, message: event.target.value }));
  };

  const handleFromNodeChange = (value: string) => {
    setFormData((prevData) => ({
      ...prevData,
      fromNodeId: parseInt(value),
    }));
  };

  const handleTargetNodeChange = (value: string) => {
    const [, rawId] = value.split(':');
    const nodeId = parseInt(rawId);
    const selected = availableNodes.find((n) => n.id === nodeId) ?? null;
    setTargetNode(selected);
    setTargetNodeSelectValue(value);
    setFormData((prevData) => ({
      ...prevData,
      targetNodeId: nodeId,
    }));
  };

  // Filter available target nodes (exclude the selected from node)
  const availableTargetNodes = availableNodes.filter(
    (node) => node.id !== formData.fromNodeId
  );

  // Resolve the target, whether it was picked here or locked by the caller
  const selectedTargetNode =
    availableNodes.find((node) => node.id === formData.targetNodeId) ?? targetNode;
  const isExternalTarget = selectedTargetNode?.type === "external";

  if (loading) {
    return (
      <Box className="node-form-loading">
        <Spinner loading />
        <Text>Loading nodes...</Text>
      </Box>
    );
  }

  return (
    <Box className="node-form">
      <Callout.Root variant="soft" mb="4">
        <Callout.Icon>
          <InfoCircledIcon />
        </Callout.Icon>
        <Callout.Text>
          Create a connection invitation to a node in your organization or a discoverable node on the PACT Network.
          The target node will need to accept this invitation to establish the connection and exchange credentials.
          Connections to external nodes are created immediately, using the credentials their operator gave you.
        </Callout.Text>
      </Callout.Root>

      <Form.Root autoComplete="off" onSubmit={handleSubmit}>
        {/* From Node Selection */}
        <Form.Field name="fromNodeId" className="form-field">
          <Box style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px' }}>
            <Form.Label className="field-label" style={{ margin: 0 }}>
              From Node<span className="required-asterisk">*</span>
            </Form.Label>
            <Tooltip content="Select the node that will initiate the connection." delayDuration={0}>
              <InfoCircledIcon
                width={20}
                height={20}
                color="var(--accent-12)"
                style={{ cursor: "help" }}
              />
            </Tooltip>
          </Box>
          {lockedFromNodeId ? (
            <div className="readonly-field">
              {availableNodes.find((n) => n.id === lockedFromNodeId)?.name ?? `Node #${lockedFromNodeId}`}
            </div>
          ) : (
            <div ref={fromNodeWrapperRef}>
              <Select.Root
                value={formData.fromNodeId > 0 ? formData.fromNodeId.toString() : undefined}
                onValueChange={handleFromNodeChange}
                onOpenChange={(open) => { if (open) setFromNodeContentWidth(fromNodeWrapperRef.current?.offsetWidth ?? 0); }}
              >
                <Select.Trigger placeholder="Select source node" style={{ width: '100%' }} />
                <Select.Content position="popper" style={{ minWidth: fromNodeContentWidth || undefined }}>
                  {availableNodes.length === 0 ? (
                    <Select.Item value="none" disabled>No available nodes</Select.Item>
                  ) : (
                    availableNodes.map((node) => (
                      <Select.Item key={node.id} value={node.id.toString()}>
                        {node.name} ({node.type})
                      </Select.Item>
                    ))
                  )}
                </Select.Content>
              </Select.Root>
            </div>
          )}
        </Form.Field>

        {/* Target Node Selection */}
        <Form.Field name="targetNodeId" className="form-field">
          <Box style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px' }}>
            <Form.Label className="field-label" style={{ margin: 0 }}>
              Target Node<span className="required-asterisk">*</span>
            </Form.Label>
            <Tooltip content="Select the node that will receive the connection invitation. The target node must accept the invitation to establish the connection." delayDuration={0}>
              <InfoCircledIcon
                width={20}
                height={20}
                color="var(--accent-12)"
                style={{ cursor: "help" }}
              />
            </Tooltip>
          </Box>
          {lockedTargetNodeId ? (
            <div className="readonly-field">
              {lockedTargetNodeName ?? `Node #${lockedTargetNodeId}`}
            </div>
          ) : (
            <div ref={targetNodeWrapperRef}>
              <Select.Root
                value={targetNodeSelectValue}
                onValueChange={handleTargetNodeChange}
                disabled={!formData.fromNodeId}
                onOpenChange={(open) => { if (open) setTargetNodeContentWidth(targetNodeWrapperRef.current?.offsetWidth ?? 0); }}
              >
                <Select.Trigger placeholder={formData.fromNodeId ? "Select target node" : "Select source node first"} style={{ width: '100%' }} />
                <Select.Content position="popper" style={{ minWidth: targetNodeContentWidth || undefined }}>
                {availableTargetNodes.length === 0 ? (
                  <Select.Item value="none" disabled>
                    {formData.fromNodeId ? "No other nodes available" : "Select source node first"}
                  </Select.Item>
                ) : (() => {
                  const ownNodes = availableTargetNodes.filter((n) => !n.isDiscoverable);
                  const discoverableNodes = availableTargetNodes.filter((n) => n.isDiscoverable);
                  return (
                    <>
                      {ownNodes.length > 0 && (
                        <Select.Group>
                          <Select.Label>Your Nodes</Select.Label>
                          {ownNodes.map((node) => {
                            const isConnected = connectedNodeIds.has(node.id);
                            return (
                              <Select.Item key={node.id} value={`own:${node.id}`} disabled={isConnected}>
                                <Flex align="center" gap="2">
                                  <span style={{ flex: 1 }}>{node.name} ({node.type})</span>
                                  {isConnected && <Link2Icon style={{ opacity: 0.6, flexShrink: 0 }} />}
                                </Flex>
                              </Select.Item>
                            );
                          })}
                        </Select.Group>
                      )}
                      {discoverableNodes.length > 0 && (
                        <Select.Group>
                          <Select.Label>
                            <Flex align="center" gap="1">
                              PACT Network
                              <Tooltip
                                content="Discoverable nodes from other organizations. Nodes from your own organization appear here but are disabled — use Your Nodes above to connect to them."
                                delayDuration={0}
                              >
                                <InfoCircledIcon style={{ cursor: "help", opacity: 0.7 }} />
                              </Tooltip>
                            </Flex>
                          </Select.Label>
                          {discoverableNodes.map((node) => {
                            const isConnected = connectedNodeIds.has(node.id);
                            const isOwnOrg = node.organizationId === profileData?.organizationId;
                            return (
                              <Select.Item key={node.id} value={`net:${node.id}`} disabled={isConnected || isOwnOrg}>
                                <Flex align="center" gap="2">
                                  <span style={{ flex: 1 }}>{node.name} ({node.organizationName})</span>
                                  {(isConnected || isOwnOrg) && <Link2Icon style={{ opacity: 0.6, flexShrink: 0 }} />}
                                </Flex>
                              </Select.Item>
                            );
                          })}
                        </Select.Group>
                      )}
                    </>
                  );
                })()}
              </Select.Content>
            </Select.Root>
            </div>
          )}
        </Form.Field>

        {/* Credentials (external targets only) */}
        {isExternalTarget && (
          <>
            <Callout.Root variant="soft" mb="4">
              <Callout.Icon>
                <InfoCircledIcon />
              </Callout.Icon>
              <Callout.Text>
                <strong>{selectedTargetNode?.name}</strong> is an external node, so it
                issues its own credentials. Enter the client ID and secret its operator
                gave you — they are stored on this connection and used only for requests
                sent through it. The connection is created immediately; the external
                node does not need to accept it.
              </Callout.Text>
            </Callout.Root>

            <FormField name="clientId" label="Client ID" required>
              <TextField
                required
                value={formData.clientId ?? ""}
                placeholder="OAuth2 client ID"
                tooltip="The OAuth2 client ID issued to you by the external node's operator."
                onChange={(event) =>
                  setFormData((prev) => ({ ...prev, clientId: event.target.value }))
                }
              />
            </FormField>

            <FormField name="clientSecret" label="Client Secret" required>
              <TextField
                required
                type="password"
                value={formData.clientSecret ?? ""}
                placeholder="OAuth2 client secret"
                tooltip="The OAuth2 client secret issued to you by the external node's operator. It is stored encrypted and never shown again."
                onChange={(event) =>
                  setFormData((prev) => ({ ...prev, clientSecret: event.target.value }))
                }
              />
            </FormField>
          </>
        )}

        {/* Optional Message (not applicable to external nodes, which cannot receive it) */}
        {!isExternalTarget && (
        <Form.Field name="message" className="form-field">
          <Box style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px' }}>
            <Form.Label className="field-label" style={{ margin: 0 }}>
              Message (Optional)
            </Form.Label>
            <Tooltip content="You can include a message to provide context about why you want to establish this connection." delayDuration={0}>
              <InfoCircledIcon
                width={20}
                height={20}
                color="var(--accent-12)"
                style={{ cursor: "help" }}
              />
            </Tooltip>
          </Box>
          <Form.Control asChild>
            <textarea
              value={formData.message}
              onChange={handleMessageChange}
              placeholder="Add an optional message for the target node"
              rows={4}
              className="editable-field"
              style={{
                resize: "vertical",
                fontFamily: "inherit",
              }}
            />
          </Form.Control>
        </Form.Field>
        )}

        <Flex justify="end" gap="3" mt="6">
          {status !== "success" && (
            <>
              <Button
                type="button"
                color="jade"
                onClick={onCancel}
                disabled={creating}
              >
                Cancel
              </Button>
              <Form.Submit asChild>
                <Button
                  type="submit"
                  disabled={creating || availableNodes.length === 0}
                >
                  {creating && <Spinner loading />}
                  {creating
                    ? "Creating..."
                    : isExternalTarget
                      ? "Create Connection"
                      : "Create Invitation"}
                </Button>
              </Form.Submit>
            </>
          )}
        </Flex>
      </Form.Root>

      {status === "success" && (
        <Callout.Root color="green" highContrast variant="surface" mt="4">
          <Callout.Icon>
            <CheckIcon />
          </Callout.Icon>
          <Callout.Text>
            <Box style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
              {isExternalTarget ? (
                <span>
                  Connection to <strong>{lockedTargetNodeName ?? selectedTargetNode?.name}</strong> created.
                </span>
              ) : targetNodeSelectValue?.startsWith("net:") || lockedTargetNodeId ? (
                <span>
                  Your connection invitation has been sent to <strong>{lockedTargetNodeName ?? targetNode?.name}</strong>.
                  The organization will be notified and you will receive an email confirmation once they accept.
                </span>
              ) : (
                <span>
                  Connection invitation sent to <strong>{targetNode?.name}</strong>. Go to that node's dashboard to accept it.
                </span>
              )}
              <Box style={{ display: "flex", gap: "8px" }}>
                {!isExternalTarget && !targetNodeSelectValue?.startsWith("net:") && !lockedTargetNodeId && targetNode && (
                  <Button size="2" variant="soft" color="green" onClick={() => { onCancel?.(); navigate(`/nodes/${targetNode?.id}`); }}>
                    Go to {targetNode?.name}
                  </Button>
                )}
                <Button size="2" color="jade" onClick={onCancel}>
                  Close
                </Button>
              </Box>
            </Box>
          </Callout.Text>
        </Callout.Root>
      )}

      {status === "error" && (
        <Callout.Root color="bronze" highContrast variant="surface" mt="4">
          <Callout.Icon>
            <ExclamationTriangleIcon />
          </Callout.Icon>
          <Callout.Text>
            {errorMessage ||
              (isExternalTarget
                ? "Error creating connection, please try again."
                : "Error creating invitation, please try again.")}
          </Callout.Text>
        </Callout.Root>
      )}
    </Box>
  );
};

export default CreateNodeConnectionForm;
