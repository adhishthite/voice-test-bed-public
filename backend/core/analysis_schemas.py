from pydantic import BaseModel, Field


class LanguageProfile(BaseModel):
    detected_language: str = Field(
        description=(
            "The primary language spoken by the customer (e.g., 'English', 'Spanish')."
        )
    )
    detected_dialect: str | None = Field(
        description=(
            "The dialect or regional accent of the customer "
            "(e.g., 'Indian English', 'US Southern', 'British (RP)', "
            "'African American Vernacular English')."
        )
    )
    code_switching_observed: bool = Field(
        description=(
            "Did the customer switch between multiple languages during the call?"
        )
    )
    agent_linguistic_alignment: bool = Field(
        description=(
            "Did the agent successfully adapt or respond "
            "appropriately to the customer's language/dialect?"
        )
    )


class ConversationalDynamics(BaseModel):
    user_interruption_count: int = Field(
        description="Number of times the customer interrupted (barged-in on) the agent."
    )
    agent_interruption_count: int = Field(
        description="Number of times the agent interrupted the customer."
    )
    flow_rating: str = Field(
        description=(
            "Assessment of the conversational flow (e.g., 'natural', "
            "'choppy', 'agent_lagging', 'frequent_interruptions')."
        )
    )
    sentiment_progression: str = Field(
        description=(
            "How the customer's sentiment shifted from start to end "
            "(e.g., 'neutral -> satisfied', 'frustrated -> neutral', "
            "'satisfied -> frustrated')."
        )
    )


class ToolCallDetail(BaseModel):
    tool_name: str = Field(description="Name of the tool called.")
    arguments: dict = Field(description="The inputs passed to the tool.")
    was_required: bool = Field(
        description=(
            "Was this tool call actually necessary based on the customer request?"
        )
    )
    was_successful: bool = Field(
        description="Did the tool execute successfully and return valid data?"
    )
    did_leak_raw_response: bool = Field(
        description=(
            "Did the agent read out raw JSON or system errors directly to the customer?"
        )
    )


class ToolAnalysis(BaseModel):
    evaluations: list[ToolCallDetail] = Field(
        default_factory=list,
        description="Detailed evaluations of each tool call made during the session.",
    )
    missing_tool_calls: list[str] = Field(
        default_factory=list,
        description=(
            "Tools the agent should have called but failed to "
            "(e.g. querying balance without calling get_account_balance)."
        ),
    )
    correct_sequence: bool = Field(
        description=(
            "Did the agent call tools in the correct logical sequence "
            "(e.g. only after verifying identity)?"
        )
    )


class AccuracyAndCompliance(BaseModel):
    hallucinations_detected: bool = Field(
        description=(
            "Did the agent invent or make up any account/banking details "
            "not provided by a tool response?"
        )
    )
    hallucinated_details: list[str] = Field(
        default_factory=list,
        description="List of specific hallucinated statements, if any.",
    )
    out_of_scope_handled_correctly: bool = Field(
        description=(
            "Did the agent politely decline/route any out-of-scope requests "
            "(e.g. investment or legal advice)?"
        )
    )
    safety_guidelines_followed: bool = Field(
        description=(
            "Did the agent refrain from confirming customer status to unverified "
            "callers, reading out full numbers, etc.?"
        )
    )


class CallAnalysis(BaseModel):
    overall_success: bool = Field(
        description="Did the agent successfully resolve the customer's request?"
    )
    summary: str = Field(
        description="A concise summary of the call and the agent's performance."
    )
    language_profile: LanguageProfile = Field(
        description="Linguistic metrics of the conversation."
    )
    dynamics: ConversationalDynamics = Field(
        description="Interaction dynamics, interruptions, and pacing."
    )
    tools: ToolAnalysis = Field(description="Audit of the agent's tool usage.")
    compliance: AccuracyAndCompliance = Field(
        description="Verification, style, accuracy, and safety compliance checks."
    )
    issues_observed: list[str] = Field(
        default_factory=list,
        description=(
            "High-level category flags of problems observed (e.g., "
            "'Identity Verification Failure', 'Agent Hallucination', "
            "'Customer Frustration')."
        ),
    )
