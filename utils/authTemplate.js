// Meta writes the wording of AUTHENTICATION templates itself and rejects custom
// body or footer text, headers and other buttons. So the create form's
// components can't be sent as they are.
//
// Returns:
//   metaComponents  – what Meta accepts when creating a copy-code template
//   savedComponents – the finished template as Meta stores it (Meta turns the
//                     OTP button into a URL button with {{1}}), so previews and
//                     every existing send path treat it like any other template
export function buildAuthTemplateComponents(components = []) {
  const find = (type) =>
    components.find((c) => c.type?.toUpperCase() === type);

  const example = find("BODY")?.example?.body_text?.[0]?.[0] || "123456";

  // "This code expires in 5 minutes" → 5. Meta allows 1 to 90.
  const minutes = Number(find("FOOTER")?.text?.match(/(\d+)\s*min/i)?.[1]);
  const hasExpiry = minutes >= 1 && minutes <= 90;

  const metaComponents = [
    { type: "BODY", add_security_recommendation: true },
    ...(hasExpiry
      ? [{ type: "FOOTER", code_expiration_minutes: minutes }]
      : []),
    {
      type: "BUTTONS",
      buttons: [{ type: "OTP", otp_type: "COPY_CODE", text: "Copy code" }],
    },
  ];

  const savedComponents = [
    {
      type: "BODY",
      text: "*{{1}}* is your verification code. For your security, do not share this code.",
      example: { body_text: [[example]] },
    },
    ...(hasExpiry
      ? [{ type: "FOOTER", text: `This code expires in ${minutes} minutes.` }]
      : []),
    {
      type: "BUTTONS",
      buttons: [
        {
          type: "URL",
          text: "Copy code",
          url: "https://www.whatsapp.com/otp/code/?otp_type=COPY_CODE&code=otp{{1}}",
          example: [example],
        },
      ],
    },
  ];

  return { metaComponents, savedComponents };
}
