import path from "node:path";
import { fileURLToPath } from "node:url";
import swaggerJsdoc from "swagger-jsdoc";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Generates the OpenAPI 3.0 specification for MConnect Backend API.
 * Uses forward slashes in globs so swagger-jsdoc discovers files reliably on Windows.
 */
export function buildSwaggerSpec(env) {
  const routesGlob = path.resolve(__dirname, "../routes/*.js").replace(/\\/g, "/");
  const moduleRoutesGlob = path
    .resolve(__dirname, "../modules/**/*.routes.js")
    .replace(/\\/g, "/");

  return swaggerJsdoc({
    definition: {
      openapi: "3.0.3",
      info: {
        title: "MConnect Backend API",
        version: "1.0.0",
        description:
          "Versioned REST API for MConnect – ABMM Digital Card & Community Vyapar. Includes Email OTP authentication (Gmail SMTP via Nodemailer), HS256 JWT access tokens, atomically rotating HttpOnly refresh cookies, RBAC middleware, Member Profile & Directory APIs (Phase 3.1–3.3), and isolated Admin Member Management & Audit Log APIs (Phase 3.4).",
      },
      servers: [
        {
          url: `http://localhost:${env.port}`,
          description: "Local development server",
        },
      ],
      components: {
        securitySchemes: {
          bearerAuth: {
            type: "http",
            scheme: "bearer",
            bearerFormat: "JWT",
            description:
              "Short-lived HS256 JWT access token returned by `/api/v1/auth/verify-otp` and `/api/v1/auth/refresh`.",
          },
          refreshCookie: {
            type: "apiKey",
            in: "cookie",
            name: "mconnect_refresh_token",
            description: "HttpOnly rotating refresh token cookie scoped to `/api/v1/auth`.",
          },
        },
        schemas: {
          SendOtpRequest: {
            type: "object",
            required: ["email", "purpose"],
            properties: {
              email: {
                type: "string",
                format: "email",
                example: "member@example.com",
                description: "User email address (normalized to lowercase).",
              },
              purpose: {
                type: "string",
                enum: ["login", "registration"],
                example: "registration",
              },
            },
          },
          VerifyOtpRequest: {
            type: "object",
            required: ["email", "code", "purpose"],
            properties: {
              email: {
                type: "string",
                format: "email",
                example: "member@example.com",
              },
              code: {
                type: "string",
                example: "482910",
                description: "6-digit verification code sent by email.",
              },
              purpose: {
                type: "string",
                enum: ["login", "registration"],
                example: "registration",
              },
              mobile: {
                type: "string",
                nullable: true,
                example: "9826099881",
                description:
                  "Optional contact mobile number collected during registration. Stored as UNVERIFIED (mobileVerifiedAt remains null).",
              },
            },
          },
          SafeUser: {
            type: "object",
            properties: {
              id: { type: "string", example: "676a6b8c4e1a2b3c4d5e6f70" },
              email: { type: "string", format: "email", example: "member@example.com" },
              emailVerifiedAt: { type: "string", format: "date-time", nullable: true },
              mobile: { type: "string", nullable: true, example: "+919826099881" },
              mobileVerifiedAt: {
                type: "string",
                format: "date-time",
                nullable: true,
                example: null,
                description: "Always null until a future mobile verification mechanism is implemented.",
              },
              role: {
                type: "string",
                enum: ["community_member", "business_owner", "directory_admin"],
                example: "community_member",
              },
              status: {
                type: "string",
                enum: ["active", "blocked"],
                example: "active",
              },
            },
          },
          AuthTokenResponse: {
            type: "object",
            properties: {
              success: { type: "boolean", example: true },
              message: { type: "string", example: "Login successful" },
              data: {
                type: "object",
                properties: {
                  accessToken: { type: "string" },
                  expiresIn: { type: "string", example: "15m" },
                  expiresInSeconds: { type: "integer", example: 900 },
                  isNewUser: { type: "boolean", example: false },
                  user: { $ref: "#/components/schemas/SafeUser" },
                },
              },
            },
          },
          MemberBusiness: {
            type: "object",
            properties: {
              name: { type: "string", example: "Laddha Textiles & Trading Co." },
              designation: { type: "string", example: "Founder & Managing Director" },
              category: {
                type: "string",
                enum: [
                  "",
                  "Textiles & Garments",
                  "Jewellery & Gems",
                  "Hardware & Building",
                  "Electronics & IT",
                  "Grocery & Dry Fruits",
                  "Healthcare & Pharma",
                  "Food, Sweets & Cafe",
                  "Professional Services",
                  "Automobile & Transport",
                  "General Retail & Others",
                ],
                example: "Textiles & Garments",
              },
              address: { type: "string", example: "Shop 24, M.T. Cloth Market, Indore, MP" },
              mapUrl: { type: "string", example: "https://maps.google.com/?q=MT+Cloth+Market+Indore" },
              website: { type: "string", example: "https://example.com" },
              products: {
                type: "array",
                items: { type: "string" },
                example: ["Chanderi Silk Sarees", "Maheshwari Handloom"],
              },
            },
          },
          MemberVisibility: {
            type: "object",
            properties: {
              showMobile: { type: "boolean", default: false },
              showHomeAddress: { type: "boolean", default: false },
              showBusinessInfo: { type: "boolean", default: true },
              showProfilePhoto: { type: "boolean", default: true },
            },
          },
          CoarseLocation: {
            type: "object",
            nullable: true,
            description: "Public/Admin coarse location. Never contains postalCode, latitude, longitude, or source.",
            properties: {
              country: { type: "string", example: "India" },
              state: { type: "string", example: "Madhya Pradesh" },
              city: { type: "string", example: "Indore" },
              area: { type: "string", example: "Annapurna" },
            },
          },
          OwnerLocation: {
            type: "object",
            nullable: true,
            description: "Owner-scoped structured location including private postalCode and coordinates.",
            properties: {
              country: { type: "string", example: "India" },
              state: { type: "string", example: "Madhya Pradesh" },
              city: { type: "string", example: "Indore" },
              area: { type: "string", example: "Annapurna" },
              postalCode: { type: "string", nullable: true, example: "452009" },
              latitude: { type: "number", nullable: true, example: 22.6951 },
              longitude: { type: "number", nullable: true, example: 75.8398 },
              source: { type: "string", enum: ["gps", "manual"], example: "gps" },
            },
          },
          LocationInput: {
            type: "object",
            required: ["country", "state", "city"],
            additionalProperties: false,
            properties: {
              country: { type: "string", minLength: 2, maxLength: 80, example: "India" },
              state: { type: "string", minLength: 2, maxLength: 80, example: "Madhya Pradesh" },
              city: { type: "string", minLength: 2, maxLength: 100, example: "Indore" },
              area: { type: "string", maxLength: 120, example: "Annapurna" },
              postalCode: { type: "string", nullable: true, example: "452009" },
              latitude: { type: "number", nullable: true, minimum: -90, maximum: 90, example: 22.6951 },
              longitude: { type: "number", nullable: true, minimum: -180, maximum: 180, example: 75.8398 },
              source: { type: "string", enum: ["gps", "manual"], default: "manual" },
            },
          },
          LocationPatchInput: {
            type: "object",
            additionalProperties: false,
            description: "Partial location update merged with stored location before validation. Coordinates must be paired or both null.",
            properties: {
              country: { type: "string", minLength: 2, maxLength: 80 },
              state: { type: "string", minLength: 2, maxLength: 80 },
              city: { type: "string", minLength: 2, maxLength: 100 },
              area: { type: "string", nullable: true, maxLength: 120 },
              postalCode: { type: "string", nullable: true },
              latitude: { type: "number", nullable: true, minimum: -90, maximum: 90 },
              longitude: { type: "number", nullable: true, minimum: -180, maximum: 180 },
              source: { type: "string", enum: ["gps", "manual"] },
            },
          },
          CoarseLocationPatchInput: {
            type: "object",
            additionalProperties: false,
            description: "Admin coarse-only location update. Strictly forbids postalCode, latitude, longitude, and source.",
            properties: {
              country: { type: "string", minLength: 2, maxLength: 80 },
              state: { type: "string", minLength: 2, maxLength: 80 },
              city: { type: "string", minLength: 2, maxLength: 100 },
              area: { type: "string", nullable: true, maxLength: 120 },
            },
          },
          CreateMemberProfileRequest: {
            type: "object",
            required: ["fullName", "gotra"],
            additionalProperties: false,
            description: "Requires either structured `location` (new flow) or legacy `kshetra`. Rejects client-supplied `memberCode` and manual `abmmId`.",
            properties: {
              fullName: { type: "string", example: "Rajat Laddha" },
              gotra: { type: "string", example: "Laddha (Maheshwari)" },
              kshetra: {
                type: "string",
                enum: [
                  "Annapurna",
                  "Balaji",
                  "Bijasan",
                  "Dakshin",
                  "Hiway",
                  "Madhya",
                  "Meghdoot",
                  "Poorvi",
                  "Sanyogeetaganj",
                ],
                example: "Annapurna",
              },
              location: { $ref: "#/components/schemas/LocationInput" },
              mobile: { type: "string", nullable: true, example: "9826099881" },
              homeAddress: { type: "string", example: "42, Usha Nagar Extension, Indore" },
              homeMapUrl: { type: "string", example: "https://maps.google.com/?q=Annapurna+Road+Indore" },
              profilePhoto: { type: "string", example: "https://example.com/photo.jpg" },
              cardTheme: {
                type: "string",
                enum: ["royal-gold-navy", "heritage-maroon", "emerald-green", "onyx-titanium"],
                example: "royal-gold-navy",
              },
              business: { $ref: "#/components/schemas/MemberBusiness" },
              visibility: { $ref: "#/components/schemas/MemberVisibility" },
            },
          },
          UpdateMemberProfileRequest: {
            type: "object",
            additionalProperties: false,
            description: "Partial owner update. Rejects immutable `memberCode` and manual `abmmId`. Personal location updates never reset approval status.",
            properties: {
              fullName: { type: "string" },
              gotra: { type: "string" },
              kshetra: {
                type: "string",
                enum: [
                  "Annapurna",
                  "Balaji",
                  "Bijasan",
                  "Dakshin",
                  "Hiway",
                  "Madhya",
                  "Meghdoot",
                  "Poorvi",
                  "Sanyogeetaganj",
                ],
              },
              location: { $ref: "#/components/schemas/LocationPatchInput" },
              mobile: { type: "string", nullable: true },
              homeAddress: { type: "string" },
              homeMapUrl: { type: "string" },
              profilePhoto: { type: "string" },
              cardTheme: {
                type: "string",
                enum: ["royal-gold-navy", "heritage-maroon", "emerald-green", "onyx-titanium"],
              },
              business: { $ref: "#/components/schemas/MemberBusiness" },
              visibility: { $ref: "#/components/schemas/MemberVisibility" },
            },
          },
          MemberProfile: {
            type: "object",
            properties: {
              id: { type: "string", example: "676a6b8c4e1a2b3c4d5e6f71" },
              memberCode: { type: "string", nullable: true, example: "MC-2026-000001" },
              fullName: { type: "string", example: "Rajat Laddha" },
              gotra: { type: "string", example: "Laddha (Maheshwari)" },
              kshetra: { type: "string", nullable: true, example: "Annapurna" },
              location: { $ref: "#/components/schemas/OwnerLocation" },
              abmmId: { type: "string", nullable: true, example: "ABMM-MP-2024-8891" },
              mobile: { type: "string", nullable: true, example: "+919826099881" },
              homeAddress: { type: "string" },
              homeMapUrl: { type: "string" },
              profilePhoto: { type: "string" },
              cardTheme: { type: "string", example: "royal-gold-navy" },
              business: { $ref: "#/components/schemas/MemberBusiness" },
              visibility: { $ref: "#/components/schemas/MemberVisibility" },
              approvalStatus: {
                type: "string",
                enum: ["pending", "approved", "rejected"],
                example: "pending",
              },
              rejectionReason: { type: "string", example: "" },
              approvalReviewedAt: { type: "string", format: "date-time", nullable: true },
              resubmittedAt: { type: "string", format: "date-time", nullable: true },
              createdAt: { type: "string", format: "date-time" },
              updatedAt: { type: "string", format: "date-time" },
            },
          },
          AdminAccountSummary: {
            type: "object",
            properties: {
              id: { type: "string", nullable: true, example: "676a6b8c4e1a2b3c4d5e6f70" },
              email: { type: "string", format: "email", nullable: true, example: "member@example.com" },
              emailVerifiedAt: { type: "string", format: "date-time", nullable: true },
              mobileVerifiedAt: { type: "string", format: "date-time", nullable: true },
              role: {
                type: "string",
                nullable: true,
                enum: ["community_member", "business_owner", "directory_admin"],
              },
              status: {
                type: "string",
                nullable: true,
                enum: ["active", "blocked"],
              },
              lastLoginAt: { type: "string", format: "date-time", nullable: true },
            },
          },
          AdminMember: {
            type: "object",
            description: "Admin member view. Never exposes homeAddress, homeMapUrl, mobile, location coordinates, postalCode, passwords, tokens, or OTP hashes.",
            properties: {
              id: { type: "string", example: "676a6b8c4e1a2b3c4d5e6f71" },
              memberCode: { type: "string", nullable: true, example: "MC-2026-000001" },
              fullName: { type: "string", example: "Rajat Laddha" },
              gotra: { type: "string", example: "Laddha (Maheshwari)" },
              kshetra: { type: "string", nullable: true, example: "Annapurna" },
              location: { $ref: "#/components/schemas/CoarseLocation" },
              abmmId: { type: "string", nullable: true, example: "ABMM-MP-2024-8891" },
              profilePhoto: { type: "string" },
              cardTheme: { type: "string", example: "royal-gold-navy" },
              business: { $ref: "#/components/schemas/MemberBusiness" },
              visibility: {
                type: "object",
                properties: {
                  showMobile: { type: "boolean" },
                  showHomeAddress: { type: "boolean", example: false },
                  showBusinessInfo: { type: "boolean" },
                  showProfilePhoto: { type: "boolean" },
                },
              },
              approvalStatus: {
                type: "string",
                enum: ["pending", "approved", "rejected"],
              },
              rejectionReason: { type: "string" },
              approvalReviewedAt: { type: "string", format: "date-time", nullable: true },
              resubmittedAt: { type: "string", format: "date-time", nullable: true },
              createdAt: { type: "string", format: "date-time", nullable: true },
              updatedAt: { type: "string", format: "date-time", nullable: true },
              account: { $ref: "#/components/schemas/AdminAccountSummary" },
            },
          },
          AdminMembersListResponse: {
            type: "object",
            properties: {
              success: { type: "boolean", example: true },
              message: { type: "string", example: "Admin members list retrieved successfully" },
              data: {
                type: "object",
                properties: {
                  members: {
                    type: "array",
                    items: { $ref: "#/components/schemas/AdminMember" },
                  },
                  pagination: { $ref: "#/components/schemas/PaginationMeta" },
                },
              },
            },
          },
          AdminMemberDetailResponse: {
            type: "object",
            properties: {
              success: { type: "boolean", example: true },
              message: { type: "string", example: "Admin member details retrieved successfully" },
              data: {
                type: "object",
                properties: {
                  member: { $ref: "#/components/schemas/AdminMember" },
                },
              },
            },
          },
          AdminApprovalResponse: {
            type: "object",
            properties: {
              success: { type: "boolean", example: true },
              message: { type: "string", example: "Member profile approved successfully" },
              data: {
                type: "object",
                properties: {
                  member: {
                    type: "object",
                    properties: {
                      id: { type: "string" },
                      approvalStatus: { type: "string", enum: ["pending", "approved", "rejected"] },
                      rejectionReason: { type: "string" },
                      approvalReviewedAt: { type: "string", format: "date-time", nullable: true },
                    },
                  },
                },
              },
            },
          },
          AdminAccountStatusResponse: {
            type: "object",
            properties: {
              success: { type: "boolean", example: true },
              message: { type: "string", example: "User account blocked and active sessions revoked" },
              data: {
                type: "object",
                properties: {
                  memberId: { type: "string" },
                  accountId: { type: "string" },
                  accountStatus: { type: "string", enum: ["active", "blocked"] },
                  memberApprovalStatus: { type: "string", enum: ["pending", "approved", "rejected"] },
                  revokedTokensCount: { type: "integer", example: 2 },
                },
              },
            },
          },
          AdminUpdateMemberResponse: {
            type: "object",
            properties: {
              success: { type: "boolean", example: true },
              message: { type: "string", example: "Member profile updated by admin" },
              data: {
                type: "object",
                properties: {
                  member: {
                    type: "object",
                    properties: {
                      id: { type: "string" },
                      fullName: { type: "string" },
                      gotra: { type: "string" },
                      kshetra: { type: "string" },
                      abmmId: { type: "string", nullable: true },
                      profilePhoto: { type: "string" },
                      cardTheme: { type: "string" },
                      business: { $ref: "#/components/schemas/MemberBusiness" },
                      visibility: {
                        type: "object",
                        properties: {
                          showMobile: { type: "boolean" },
                          showHomeAddress: { type: "boolean", example: false },
                          showBusinessInfo: { type: "boolean" },
                          showProfilePhoto: { type: "boolean" },
                        },
                      },
                      approvalStatus: { type: "string", enum: ["pending", "approved", "rejected"] },
                      updatedAt: { type: "string", format: "date-time", nullable: true },
                    },
                  },
                },
              },
            },
          },
          AuditLogEntry: {
            type: "object",
            properties: {
              id: { type: "string" },
              actorUserId: { type: "string" },
              actorRole: { type: "string", enum: ["community_member", "business_owner", "directory_admin"] },
              action: {
                type: "string",
                enum: [
                  "MEMBER_APPROVED",
                  "MEMBER_REJECTED",
                  "USER_BLOCKED",
                  "USER_UNBLOCKED",
                  "MEMBER_UPDATED_BY_ADMIN",
                  "BUSINESS_APPROVED",
                  "BUSINESS_REJECTED",
                  "BUSINESS_ARCHIVED",
                  "BUSINESS_RESTORED",
                  "BUSINESS_UPDATED_BY_ADMIN",
                  "BUSINESS_QR_REVOKED",
                ],
              },
              targetType: { type: "string", enum: ["member", "user", "business"] },
              targetId: { type: "string" },
              reason: { type: "string" },
              changedFields: {
                type: "array",
                items: { type: "string" },
              },
              metadata: { type: "object", additionalProperties: true },
              requestId: { type: "string", nullable: true },
              ip: { type: "string", nullable: true },
              createdAt: { type: "string", format: "date-time", nullable: true },
            },
          },
          AuditLogsListResponse: {
            type: "object",
            properties: {
              success: { type: "boolean", example: true },
              message: { type: "string", example: "Audit logs retrieved successfully" },
              data: {
                type: "object",
                properties: {
                  logs: {
                    type: "array",
                    items: { $ref: "#/components/schemas/AuditLogEntry" },
                  },
                  pagination: { $ref: "#/components/schemas/PaginationMeta" },
                },
              },
            },
          },
          AdminBusinessAccountStatusRequest: {
            type: "object",
            required: ["status"],
            additionalProperties: false,
            properties: {
              status: { type: "string", enum: ["active", "archived"] },
              reason: { type: "string", maxLength: 300 },
            },
          },
          AdminUpdateBusinessRequest: {
            type: "object",
            additionalProperties: false,
            description:
              "Excludes ownership IDs, reviewer metadata, moderation state, archive state, businessPhone/whatsappNumber, QR, counters, and migration fields. Unchanged major fields preserve approval; actual major-field changes on approved businesses reset to pending.",
            properties: {
              name: { type: "string", minLength: 2, maxLength: 150 },
              designation: { type: "string", maxLength: 120 },
              category: {
                type: "string",
                enum: [
                  "Textiles & Garments",
                  "Jewellery & Gems",
                  "Hardware & Building",
                  "Electronics & IT",
                  "Grocery & Dry Fruits",
                  "Healthcare & Pharma",
                  "Food, Sweets & Cafe",
                  "Professional Services",
                  "Automobile & Transport",
                  "General Retail & Others",
                ],
              },
              kshetra: {
                type: "string",
                enum: [
                  "Annapurna",
                  "Balaji",
                  "Bijasan",
                  "Dakshin",
                  "Hiway",
                  "Madhya",
                  "Meghdoot",
                  "Poorvi",
                  "Sanyogeetaganj",
                ],
              },
              description: { type: "string", maxLength: 600 },
              address: { type: "string", maxLength: 300 },
              mapUrl: { type: "string", maxLength: 500 },
              website: { type: "string", maxLength: 500 },
              logoUrl: { type: "string", maxLength: 500 },
              products: {
                type: "array",
                maxItems: 30,
                items: { type: "string", maxLength: 80 },
              },
              visibility: { $ref: "#/components/schemas/BusinessVisibility" },
              businessHours: { $ref: "#/components/schemas/BusinessHoursInput" },
              communityOffer: { $ref: "#/components/schemas/CommunityOfferInput" },
            },
          },
          AdminBusinessSummary: {
            type: "object",
            properties: {
              id: { type: "string" },
              name: { type: "string" },
              designation: { type: "string" },
              category: { type: "string" },
              kshetra: { type: "string", nullable: true },
              location: { $ref: "#/components/schemas/CoarseLocation" },
              logoUrl: { type: "string" },
              isPrimary: { type: "boolean" },
              isActive: { type: "boolean" },
              archivedAt: { type: "string", format: "date-time", nullable: true },
              approvalStatus: { type: "string", enum: ["pending", "approved", "rejected"] },
              rejectionReason: { type: "string" },
              approvalReviewedAt: { type: "string", format: "date-time", nullable: true },
              resubmittedAt: { type: "string", format: "date-time", nullable: true },
              createdAt: { type: "string", format: "date-time", nullable: true },
              updatedAt: { type: "string", format: "date-time", nullable: true },
              owner: {
                type: "object",
                properties: {
                  id: { type: "string", nullable: true },
                  fullName: { type: "string", nullable: true },
                  gotra: { type: "string", nullable: true },
                  kshetra: { type: "string", nullable: true },
                  location: { $ref: "#/components/schemas/CoarseLocation" },
                  approvalStatus: { type: "string", nullable: true },
                },
              },
              account: {
                type: "object",
                properties: {
                  id: { type: "string", nullable: true },
                  email: { type: "string", nullable: true },
                  emailVerifiedAt: { type: "string", format: "date-time", nullable: true },
                  role: { type: "string", nullable: true },
                  status: { type: "string", nullable: true },
                  lastLoginAt: { type: "string", format: "date-time", nullable: true },
                },
              },
            },
          },
          AdminBusinessDetail: {
            allOf: [
              { $ref: "#/components/schemas/AdminBusinessSummary" },
              {
                type: "object",
                properties: {
                  description: { type: "string" },
                  address: { type: "string" },
                  mapUrl: { type: "string" },
                  website: { type: "string" },
                  products: { type: "array", items: { type: "string" } },
                  businessPhone: { type: "string", nullable: true },
                  whatsappNumber: { type: "string", nullable: true },
                  visibility: { $ref: "#/components/schemas/BusinessVisibility" },
                  businessHours: {
                    allOf: [{ $ref: "#/components/schemas/BusinessHours" }],
                    nullable: true,
                  },
                  communityOffer: { $ref: "#/components/schemas/CommunityOffer" },
                  approvalReviewedBy: { type: "string", nullable: true },
                },
              },
            ],
          },
          AdminBusinessesListResponse: {
            type: "object",
            properties: {
              success: { type: "boolean", example: true },
              message: { type: "string", example: "Admin businesses list retrieved successfully" },
              data: {
                type: "object",
                properties: {
                  businesses: {
                    type: "array",
                    items: { $ref: "#/components/schemas/AdminBusinessSummary" },
                  },
                  pagination: { $ref: "#/components/schemas/PaginationMeta" },
                },
              },
            },
          },
          AdminBusinessDetailResponse: {
            type: "object",
            properties: {
              success: { type: "boolean", example: true },
              message: { type: "string", example: "Admin business details retrieved successfully" },
              data: {
                type: "object",
                properties: {
                  business: { $ref: "#/components/schemas/AdminBusinessDetail" },
                },
              },
            },
          },
          AdminBusinessMutation: {
            type: "object",
            description:
              "Controlled Admin mutation response shape matching formatAdminBusinessMutationResult(). Includes approvalReviewedBy; omits businessPhone, whatsappNumber, and createdAt.",
            properties: {
              id: { type: "string", example: "676a6b8c4e1a2b3c4d5e6f80" },
              name: { type: "string", example: "Laddha Silk Emporium" },
              designation: { type: "string" },
              category: { type: "string", example: "Textiles & Garments" },
              kshetra: { type: "string", example: "Annapurna" },
              description: { type: "string" },
              address: { type: "string" },
              mapUrl: { type: "string" },
              website: { type: "string" },
              logoUrl: { type: "string" },
              products: { type: "array", items: { type: "string" } },
              visibility: { $ref: "#/components/schemas/BusinessVisibility" },
              businessHours: {
                allOf: [{ $ref: "#/components/schemas/BusinessHours" }],
                nullable: true,
              },
              communityOffer: { $ref: "#/components/schemas/CommunityOffer" },
              isPrimary: { type: "boolean", example: false },
              isActive: { type: "boolean", example: true },
              archivedAt: { type: "string", format: "date-time", nullable: true },
              approvalStatus: {
                type: "string",
                enum: ["pending", "approved", "rejected"],
                example: "pending",
              },
              rejectionReason: { type: "string", example: "" },
              approvalReviewedAt: { type: "string", format: "date-time", nullable: true },
              approvalReviewedBy: { type: "string", nullable: true },
              resubmittedAt: { type: "string", format: "date-time", nullable: true },
              updatedAt: { type: "string", format: "date-time", nullable: true },
            },
          },
          AdminBusinessMutationResponse: {
            type: "object",
            properties: {
              success: { type: "boolean", example: true },
              message: { type: "string", example: "Operation completed successfully" },
              data: {
                type: "object",
                properties: {
                  business: { $ref: "#/components/schemas/AdminBusinessMutation" },
                },
              },
            },
          },
          AdminDashboardStatsResponse: {
            type: "object",
            properties: {
              success: { type: "boolean", example: true },
              message: { type: "string" },
              data: {
                type: "object",
                properties: {
                  stats: {
                    type: "object",
                    properties: {
                      totalMembers: { type: "integer", example: 10 },
                      pendingMembers: { type: "integer", example: 3 },
                      approvedMembers: { type: "integer", example: 6 },
                      rejectedMembers: { type: "integer", example: 1 },
                      blockedAccounts: {
                        type: "integer",
                        example: 1,
                        description: "Counts blocked community_member and business_owner accounts only (excludes directory_admin).",
                      },
                    },
                  },
                },
              },
            },
          },
          AdminApprovalRequest: {
            type: "object",
            required: ["decision"],
            additionalProperties: false,
            properties: {
              decision: { type: "string", enum: ["approved", "rejected"] },
              reason: { type: "string", maxLength: 300 },
            },
          },
          AdminAccountStatusRequest: {
            type: "object",
            required: ["status"],
            additionalProperties: false,
            properties: {
              status: { type: "string", enum: ["active", "blocked"] },
              reason: { type: "string", maxLength: 300 },
            },
          },
          AdminUpdateMemberRequest: {
            type: "object",
            additionalProperties: false,
            description: "Strictly excludes mobile, homeAddress, homeMapUrl, userId, role, status, email, verification fields, moderation fields, immutable memberCode, and private location coordinates/postalCode.",
            properties: {
              fullName: { type: "string" },
              gotra: { type: "string" },
              kshetra: {
                type: "string",
                enum: [
                  "Annapurna",
                  "Balaji",
                  "Bijasan",
                  "Dakshin",
                  "Hiway",
                  "Madhya",
                  "Meghdoot",
                  "Poorvi",
                  "Sanyogeetaganj",
                ],
              },
              location: { $ref: "#/components/schemas/CoarseLocationPatchInput" },
              abmmId: { type: "string", nullable: true },
              profilePhoto: { type: "string" },
              cardTheme: {
                type: "string",
                enum: ["royal-gold-navy", "heritage-maroon", "emerald-green", "onyx-titanium"],
              },
              business: { $ref: "#/components/schemas/MemberBusiness" },
              visibility: { $ref: "#/components/schemas/MemberVisibility" },
            },
          },
          PaginationMeta: {
            type: "object",
            properties: {
              page: { type: "integer", example: 1 },
              limit: { type: "integer", example: 20 },
              total: { type: "integer", example: 42 },
              totalPages: { type: "integer", example: 3 },
              hasNextPage: { type: "boolean", example: true },
              hasPrevPage: { type: "boolean", example: false },
            },
          },
          PublicMember: {
            type: "object",
            properties: {
              id: { type: "string", example: "676a6b8c4e1a2b3c4d5e6f71" },
              memberCode: { type: "string", nullable: true, example: "MC-2026-000001" },
              fullName: { type: "string", example: "Rajat Laddha" },
              gotra: { type: "string", example: "Laddha (Maheshwari)" },
              kshetra: { type: "string", nullable: true, example: "Annapurna" },
              location: { $ref: "#/components/schemas/CoarseLocation" },
              abmmId: { type: "string", nullable: true, example: "ABMM-MP-2024-8891" },
              cardTheme: { type: "string", example: "royal-gold-navy" },
              profilePhoto: { type: "string", description: "Included only when showProfilePhoto is true." },
              mobile: {
                type: "string",
                description: "Included only when BOTH showMobile is true AND the user's mobile is verified.",
              },
              business: {
                allOf: [{ $ref: "#/components/schemas/MemberBusiness" }],
                description: "Legacy embedded business subdocument. Included only when showBusinessInfo is true. Never presented as an approved registered business.",
              },
              businesses: {
                type: "array",
                maxItems: 10,
                items: { $ref: "#/components/schemas/PublicLinkedBusinessSummary" },
                description: "Read-only list of publicly eligible approved, active, non-archived registered businesses linked via ownerMemberId and ownerUserId. Included only when showBusinessInfo is true.",
              },
            },
          },
          PublicMembersListResponse: {
            type: "object",
            properties: {
              success: { type: "boolean", example: true },
              message: { type: "string", example: "Members directory retrieved successfully" },
              data: {
                type: "object",
                properties: {
                  members: {
                    type: "array",
                    items: { $ref: "#/components/schemas/PublicMember" },
                  },
                  pagination: { $ref: "#/components/schemas/PaginationMeta" },
                },
              },
            },
          },
          PublicMemberDetailResponse: {
            type: "object",
            properties: {
              success: { type: "boolean", example: true },
              message: { type: "string", example: "Member details retrieved successfully" },
              data: {
                type: "object",
                properties: {
                  member: { $ref: "#/components/schemas/PublicMember" },
                },
              },
            },
          },
          BusinessVisibility: {
            type: "object",
            additionalProperties: false,
            properties: {
              showBusinessPhone: { type: "boolean", default: false },
              showWhatsappNumber: { type: "boolean", default: false },
              showAddress: { type: "boolean", default: true },
            },
          },
          BusinessDayHours: {
            type: "object",
            additionalProperties: false,
            properties: {
              isClosed: { type: "boolean", example: false },
              openTime: { type: "string", nullable: true, pattern: "^([01]\\d|2[0-3]):[0-5]\\d$", example: "10:00" },
              closeTime: { type: "string", nullable: true, pattern: "^([01]\\d|2[0-3]):[0-5]\\d$", example: "20:30" },
            },
          },
          BusinessHours: {
            type: "object",
            description: "Structured 7-day business hours in IST (Asia/Kolkata). Supports overnight hours (closeTime < openTime). Rejects identical openTime and closeTime. Null on business responses means hours are not provided (never treated as closed).",
            properties: {
              timezone: { type: "string", enum: ["Asia/Kolkata"], example: "Asia/Kolkata" },
              days: {
                type: "object",
                properties: {
                  monday: { $ref: "#/components/schemas/BusinessDayHours" },
                  tuesday: { $ref: "#/components/schemas/BusinessDayHours" },
                  wednesday: { $ref: "#/components/schemas/BusinessDayHours" },
                  thursday: { $ref: "#/components/schemas/BusinessDayHours" },
                  friday: { $ref: "#/components/schemas/BusinessDayHours" },
                  saturday: { $ref: "#/components/schemas/BusinessDayHours" },
                  sunday: { $ref: "#/components/schemas/BusinessDayHours" },
                },
              },
            },
          },
          BusinessHoursInput: {
            type: "object",
            additionalProperties: false,
            required: ["days"],
            description: "Partial day updates preserve untouched days; final merged schedule is validated before save. Minor edit (preserves approval and QR eligibility).",
            properties: {
              timezone: { type: "string", enum: ["Asia/Kolkata"], example: "Asia/Kolkata" },
              days: {
                type: "object",
                additionalProperties: false,
                minProperties: 1,
                properties: {
                  monday: { $ref: "#/components/schemas/BusinessDayHours" },
                  tuesday: { $ref: "#/components/schemas/BusinessDayHours" },
                  wednesday: { $ref: "#/components/schemas/BusinessDayHours" },
                  thursday: { $ref: "#/components/schemas/BusinessDayHours" },
                  friday: { $ref: "#/components/schemas/BusinessDayHours" },
                  saturday: { $ref: "#/components/schemas/BusinessDayHours" },
                  sunday: { $ref: "#/components/schemas/BusinessDayHours" },
                },
              },
            },
          },
          CommunityOffer: {
            type: "object",
            description: "Informational community discount/offer config (no payments, checkout, or redemption tracking). Owner/admin view returns full config including disabled drafts.",
            properties: {
              enabled: { type: "boolean", example: true },
              title: { type: "string", maxLength: 80, example: "Special Samaj Pricing" },
              description: { type: "string", maxLength: 300, example: "Mention MConnect at the counter." },
              discountPercent: { type: "integer", nullable: true, minimum: 1, maximum: 100, example: 10 },
              couponCode: { type: "string", maxLength: 30, example: "ABMM10" },
            },
          },
          CommunityOfferInput: {
            type: "object",
            additionalProperties: false,
            description: "Partial updates are merged and validated before save. When enabled=true, title (min 2 chars) is required; discountPercent is optional (supports text-only offers). Minor edit (preserves approval and QR eligibility). Public coupon codes are NOT restricted to verified members.",
            properties: {
              enabled: { type: "boolean", example: true },
              title: { type: "string", maxLength: 80, example: "Free Consultation" },
              description: { type: "string", maxLength: 300, example: "Complimentary initial checkup." },
              discountPercent: { type: "integer", nullable: true, minimum: 1, maximum: 100, example: 15 },
              couponCode: { type: "string", nullable: true, maxLength: 30, pattern: "^[A-Z0-9_-]{3,30}$", example: "ABMM15" },
            },
          },
          PublicCommunityOffer: {
            type: "object",
            description: "Publicly displayed informational offer (included ONLY when enabled is true). Disabled offers are omitted entirely so drafts never leak. Coupon codes are publicly visible and not restricted to verified members.",
            properties: {
              enabled: { type: "boolean", enum: [true], example: true },
              title: { type: "string", example: "Special Samaj Pricing" },
              description: { type: "string", example: "Mention MConnect at the counter." },
              discountPercent: { type: "integer", minimum: 1, maximum: 100, example: 10 },
              couponCode: { type: "string", example: "ABMM10" },
            },
          },
          PublicLinkedBusinessSummary: {
            type: "object",
            description: "Read-only public summary of an eligible approved, active, non-archived business linked via ownerMemberId and ownerUserId. Excludes owner IDs, contacts, addresses, QR tokens, moderation fields, and disabled offers.",
            properties: {
              id: { type: "string", example: "676a6b8c4e1a2b3c4d5e6f80" },
              name: { type: "string", example: "Laddha Silk Emporium" },
              designation: { type: "string", example: "Founder & Partner" },
              category: { type: "string", example: "Textiles & Garments" },
              kshetra: { type: "string", example: "Annapurna" },
              logoUrl: { type: "string" },
              website: { type: "string" },
              mapUrl: {
                type: "string",
                description: "Included ONLY when business visibility.showAddress is true.",
              },
              isPrimary: { type: "boolean", example: false },
              businessHours: {
                allOf: [{ $ref: "#/components/schemas/BusinessHours" }],
                nullable: true,
              },
              communityOffer: {
                allOf: [{ $ref: "#/components/schemas/PublicCommunityOffer" }],
                description: "Included ONLY when communityOffer.enabled is true.",
              },
            },
          },
          CreateBusinessRequest: {
            type: "object",
            required: ["name", "category"],
            additionalProperties: false,
            description: "Requires either structured `location` (country, state, city) or legacy `kshetra`.",
            properties: {
              name: { type: "string", minLength: 2, maxLength: 150, example: "Laddha Silk Emporium" },
              designation: { type: "string", maxLength: 120, example: "Founder & Partner" },
              category: {
                type: "string",
                enum: [
                  "Textiles & Garments",
                  "Jewellery & Gems",
                  "Hardware & Building",
                  "Electronics & IT",
                  "Grocery & Dry Fruits",
                  "Healthcare & Pharma",
                  "Food, Sweets & Cafe",
                  "Professional Services",
                  "Automobile & Transport",
                  "General Retail & Others",
                ],
                example: "Textiles & Garments",
              },
              kshetra: {
                type: "string",
                enum: [
                  "Annapurna",
                  "Balaji",
                  "Bijasan",
                  "Dakshin",
                  "Hiway",
                  "Madhya",
                  "Meghdoot",
                  "Poorvi",
                  "Sanyogeetaganj",
                ],
                example: "Annapurna",
              },
              location: { $ref: "#/components/schemas/LocationInput" },
              description: { type: "string", maxLength: 600, example: "Wholesale Chanderi & Maheshwari sarees." },
              address: { type: "string", maxLength: 300, example: "Shop 24, M.T. Cloth Market, Indore" },
              mapUrl: { type: "string", maxLength: 500, example: "https://maps.google.com/?q=Indore" },
              website: { type: "string", maxLength: 500, example: "https://example.com" },
              logoUrl: { type: "string", maxLength: 500, example: "https://example.com/logo.png" },
              products: {
                type: "array",
                maxItems: 30,
                items: { type: "string", maxLength: 80 },
                example: ["Chanderi Sarees", "Maheshwari Handloom"],
              },
              businessPhone: { type: "string", nullable: true, example: "9826011122" },
              whatsappNumber: { type: "string", nullable: true, example: "9826011122" },
              visibility: { $ref: "#/components/schemas/BusinessVisibility" },
              businessHours: { $ref: "#/components/schemas/BusinessHoursInput" },
              communityOffer: { $ref: "#/components/schemas/CommunityOfferInput" },
            },
          },
          UpdateBusinessRequest: {
            type: "object",
            additionalProperties: false,
            description:
              "Major fields (`name`, `category`, `address`, `products`, `website`, `mapUrl`, and coarse `location` fields `country`/`state`/`city`/`area`) reset an approved business back to `pending`. Coordinate-only location corrections, `postalCode`, `source`, `businessHours`, and `communityOffer` are minor edits.",
            properties: {
              name: { type: "string", minLength: 2, maxLength: 150 },
              designation: { type: "string", maxLength: 120 },
              category: {
                type: "string",
                enum: [
                  "Textiles & Garments",
                  "Jewellery & Gems",
                  "Hardware & Building",
                  "Electronics & IT",
                  "Grocery & Dry Fruits",
                  "Healthcare & Pharma",
                  "Food, Sweets & Cafe",
                  "Professional Services",
                  "Automobile & Transport",
                  "General Retail & Others",
                ],
              },
              kshetra: {
                type: "string",
                enum: [
                  "Annapurna",
                  "Balaji",
                  "Bijasan",
                  "Dakshin",
                  "Hiway",
                  "Madhya",
                  "Meghdoot",
                  "Poorvi",
                  "Sanyogeetaganj",
                ],
              },
              location: { $ref: "#/components/schemas/LocationPatchInput" },
              description: { type: "string", maxLength: 600 },
              address: { type: "string", maxLength: 300 },
              mapUrl: { type: "string", maxLength: 500 },
              website: { type: "string", maxLength: 500 },
              logoUrl: { type: "string", maxLength: 500 },
              products: {
                type: "array",
                maxItems: 30,
                items: { type: "string", maxLength: 80 },
              },
              businessPhone: { type: "string", nullable: true },
              whatsappNumber: { type: "string", nullable: true },
              visibility: { $ref: "#/components/schemas/BusinessVisibility" },
              businessHours: { $ref: "#/components/schemas/BusinessHoursInput" },
              communityOffer: { $ref: "#/components/schemas/CommunityOfferInput" },
            },
          },
          OwnerBusiness: {
            type: "object",
            description:
              "Controlled owner response. Explicitly excludes ownerUserId, ownerMemberId, approvalReviewedBy, migratedFromMemberId, qrCodeValue, user email, and personal Member mobile/homeAddress.",
            properties: {
              id: { type: "string", example: "676a6b8c4e1a2b3c4d5e6f80" },
              name: { type: "string", example: "Laddha Silk Emporium" },
              designation: { type: "string" },
              category: { type: "string", example: "Textiles & Garments" },
              kshetra: { type: "string", nullable: true, example: "Annapurna" },
              location: { $ref: "#/components/schemas/OwnerLocation" },
              description: { type: "string" },
              address: { type: "string" },
              mapUrl: { type: "string" },
              website: { type: "string" },
              logoUrl: { type: "string" },
              products: { type: "array", items: { type: "string" } },
              businessPhone: { type: "string", nullable: true, example: "+919826011122" },
              whatsappNumber: { type: "string", nullable: true, example: "+919826011122" },
              visibility: { $ref: "#/components/schemas/BusinessVisibility" },
              businessHours: {
                allOf: [{ $ref: "#/components/schemas/BusinessHours" }],
                nullable: true,
              },
              communityOffer: { $ref: "#/components/schemas/CommunityOffer" },
              isPrimary: { type: "boolean", example: false },
              isActive: { type: "boolean", example: true },
              archivedAt: { type: "string", format: "date-time", nullable: true },
              approvalStatus: {
                type: "string",
                enum: ["pending", "approved", "rejected"],
                example: "pending",
              },
              rejectionReason: { type: "string", example: "" },
              approvalReviewedAt: { type: "string", format: "date-time", nullable: true },
              resubmittedAt: { type: "string", format: "date-time", nullable: true },
              createdAt: { type: "string", format: "date-time", nullable: true },
              updatedAt: { type: "string", format: "date-time", nullable: true },
            },
          },
          OwnerQrState: {
            type: "object",
            description: "Never exposes raw `qrCodeValue` as a separate property.",
            properties: {
              businessId: { type: "string", example: "676a6b8c4e1a2b3c4d5e6f80" },
              hasQr: { type: "boolean", example: true },
              qrPayload: {
                type: "string",
                nullable: true,
                example: "https://example.com/b/A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6",
              },
              isScannable: { type: "boolean", example: true },
            },
          },
          OwnerQrResponse: {
            type: "object",
            properties: {
              success: { type: "boolean", example: true },
              message: { type: "string", example: "Business QR status retrieved successfully" },
              data: { $ref: "#/components/schemas/OwnerQrState" },
            },
          },
          AdminRevokeQrRequest: {
            type: "object",
            additionalProperties: false,
            properties: {
              reason: { type: "string", maxLength: 300, example: "Reported QR misuse" },
            },
          },
          AdminRevokeQrResponse: {
            type: "object",
            properties: {
              success: { type: "boolean", example: true },
              message: { type: "string", example: "Business QR code revoked successfully" },
              data: {
                type: "object",
                properties: {
                  businessId: { type: "string", example: "676a6b8c4e1a2b3c4d5e6f80" },
                  hasQr: { type: "boolean", example: false },
                  revoked: { type: "boolean", example: true },
                },
              },
            },
          },
          RecordQrScanRequest: {
            type: "object",
            additionalProperties: false,
            required: ["clientEventId"],
            properties: {
              clientEventId: {
                type: "string",
                format: "uuid",
                description: "Client-generated UUID v4 unique per visit; reuse on retries for 365-day idempotency.",
                example: "550e8400-e29b-41d4-a716-446655440000",
              },
              source: {
                type: "string",
                enum: ["mobile_app", "web_fallback", "unknown"],
                default: "unknown",
                description: "Client-reported attribution (not verified device identity).",
              },
              anonVisitorKey: {
                type: "string",
                format: "uuid",
                description: "Optional random UUID v4 persisted locally for anonymous deduplication.",
              },
            },
          },
          RecordQrScanResponse: {
            type: "object",
            properties: {
              success: { type: "boolean", example: true },
              message: { type: "string", example: "QR visit recorded" },
              data: {
                type: "object",
                description: "Never exposes event IDs, visitor hashes, owner IDs, dedupe state, or raw QR tokens.",
                properties: {
                  accepted: { type: "boolean", example: true },
                  counted: { type: "boolean", example: true },
                },
              },
            },
          },
          BusinessAnalyticsRetention: {
            type: "object",
            properties: {
              retentionDays: { type: "integer", example: 365 },
              partiallyRetained: { type: "boolean", example: false },
              earliestAvailableAt: { type: "string", format: "date-time" },
              requestedFrom: { type: "string", format: "date", example: "2026-12-22" },
              effectiveFrom: { type: "string", format: "date", example: "2026-12-22" },
            },
          },
          BusinessAnalyticsResponse: {
            type: "object",
            properties: {
              success: { type: "boolean", example: true },
              message: { type: "string", example: "Business QR analytics retrieved successfully" },
              data: {
                type: "object",
                properties: {
                  businessId: { type: "string", example: "676a6b8c4e1a2b3c4d5e6f80" },
                  timezone: { type: "string", example: "Asia/Kolkata" },
                  range: {
                    type: "object",
                    properties: {
                      from: { type: "string", format: "date", example: "2026-12-22" },
                      to: { type: "string", format: "date", example: "2026-12-28" },
                    },
                  },
                  summary: {
                    type: "object",
                    properties: {
                      qualifiedVisits: { type: "integer", example: 42 },
                      todayQualifiedVisits: { type: "integer", example: 6 },
                      averageDailyQualifiedVisits: { type: "number", example: 6 },
                      averageDailyApproximateUniqueVisitors: { type: "number", example: 4.43 },
                    },
                  },
                  dailyTrend: {
                    type: "array",
                    items: {
                      type: "object",
                      properties: {
                        date: { type: "string", format: "date", example: "2026-12-28" },
                        qualifiedVisits: { type: "integer", example: 6 },
                        approximateUniqueVisitors: { type: "integer", example: 4 },
                      },
                    },
                  },
                  sourceBreakdown: {
                    type: "object",
                    properties: {
                      mobile_app: { type: "integer", example: 30 },
                      web_fallback: { type: "integer", example: 10 },
                      unknown: { type: "integer", example: 2 },
                    },
                  },
                  retentionDays: { type: "integer", example: 365 },
                  retention: { $ref: "#/components/schemas/BusinessAnalyticsRetention" },
                },
              },
            },
          },
          BusinessScansResponse: {
            type: "object",
            properties: {
              success: { type: "boolean", example: true },
              message: { type: "string", example: "Business QR scan history retrieved successfully" },
              data: {
                type: "object",
                properties: {
                  businessId: { type: "string", example: "676a6b8c4e1a2b3c4d5e6f80" },
                  timezone: { type: "string", example: "Asia/Kolkata" },
                  range: {
                    type: "object",
                    properties: {
                      from: { type: "string", format: "date", example: "2026-12-22" },
                      to: { type: "string", format: "date", example: "2026-12-28" },
                    },
                  },
                  retentionDays: { type: "integer", example: 365 },
                  retention: { $ref: "#/components/schemas/BusinessAnalyticsRetention" },
                  scans: {
                    type: "array",
                    items: {
                      type: "object",
                      description: "Never exposes visitor hashes, clientEventId, user IDs, anonymous IDs, IPs, or raw QR tokens.",
                      properties: {
                        id: { type: "string", example: "676a6b8c4e1a2b3c4d5e6f99" },
                        occurredAt: { type: "string", format: "date-time" },
                        source: { type: "string", enum: ["mobile_app", "web_fallback", "unknown"] },
                      },
                    },
                  },
                  pagination: { $ref: "#/components/schemas/PaginationMeta" },
                },
              },
            },
          },
          UpdateBusinessNotificationsRequest: {
            type: "object",
            additionalProperties: false,
            properties: {
              qrScanAlertsEnabled: { type: "boolean", example: true },
              qrScanAlertFrequency: {
                type: "string",
                enum: ["cooldown", "daily_digest"],
                example: "cooldown",
              },
              cooldownMinutes: {
                type: "integer",
                minimum: 15,
                maximum: 1440,
                example: 60,
              },
            },
          },
          BusinessNotificationsResponse: {
            type: "object",
            properties: {
              success: { type: "boolean", example: true },
              message: { type: "string", example: "Notification preferences retrieved successfully" },
              data: {
                type: "object",
                properties: {
                  businessId: { type: "string", example: "676a6b8c4e1a2b3c4d5e6f80" },
                  qrScanAlertsEnabled: { type: "boolean", example: false },
                  qrScanAlertFrequency: {
                    type: "string",
                    enum: ["cooldown", "daily_digest"],
                    example: "cooldown",
                  },
                  cooldownMinutes: { type: "integer", example: 60 },
                },
              },
            },
          },
          AdminQrOverviewResponse: {
            type: "object",
            properties: {
              success: { type: "boolean", example: true },
              message: { type: "string", example: "Platform QR analytics overview retrieved successfully" },
              data: {
                type: "object",
                properties: {
                  timezone: { type: "string", example: "Asia/Kolkata" },
                  range: {
                    type: "object",
                    properties: {
                      from: { type: "string", format: "date" },
                      to: { type: "string", format: "date" },
                    },
                  },
                  retention: { $ref: "#/components/schemas/BusinessAnalyticsRetention" },
                  summary: {
                    type: "object",
                    properties: {
                      totalBusinesses: { type: "integer", example: 120 },
                      approvedBusinesses: { type: "integer", example: 95 },
                      businessesWithQr: { type: "integer", example: 80 },
                      scannableBusinesses: { type: "integer", example: 74 },
                      businessesWithQualifiedVisits: { type: "integer", example: 42 },
                      qualifiedVisits: { type: "integer", example: 510 },
                      todayQualifiedVisits: { type: "integer", example: 35 },
                      averageDailyQualifiedVisits: { type: "number", example: 72.86 },
                    },
                  },
                  dailyTrend: {
                    type: "array",
                    items: {
                      type: "object",
                      properties: {
                        date: { type: "string", format: "date" },
                        qualifiedVisits: { type: "integer" },
                      },
                    },
                  },
                  sourceBreakdown: {
                    type: "object",
                    properties: {
                      mobile_app: { type: "integer" },
                      web_fallback: { type: "integer" },
                      unknown: { type: "integer" },
                    },
                  },
                  topBusinesses: {
                    type: "array",
                    maxItems: 10,
                    items: {
                      type: "object",
                      properties: {
                        businessId: { type: "string" },
                        businessName: { type: "string", nullable: true },
                        approvalStatus: { type: "string", nullable: true },
                        isArchived: { type: "boolean", nullable: true },
                        isMissing: { type: "boolean" },
                        qualifiedVisits: { type: "integer" },
                      },
                    },
                  },
                },
              },
            },
          },
          AdminQrBusinessesResponse: {
            type: "object",
            properties: {
              success: { type: "boolean", example: true },
              message: { type: "string", example: "Business QR analytics retrieved successfully" },
              data: {
                type: "object",
                properties: {
                  timezone: { type: "string", example: "Asia/Kolkata" },
                  range: {
                    type: "object",
                    properties: {
                      from: { type: "string", format: "date" },
                      to: { type: "string", format: "date" },
                    },
                  },
                  retention: { $ref: "#/components/schemas/BusinessAnalyticsRetention" },
                  businesses: {
                    type: "array",
                    items: {
                      type: "object",
                      properties: {
                        businessId: { type: "string" },
                        businessName: { type: "string" },
                        approvalStatus: { type: "string" },
                        isActive: { type: "boolean" },
                        isArchived: { type: "boolean" },
                        hasQr: { type: "boolean" },
                        isScannable: { type: "boolean" },
                        qualifiedVisits: { type: "integer" },
                        lastVisitAt: { type: "string", format: "date-time", nullable: true },
                        sourceBreakdown: {
                          type: "object",
                          properties: {
                            mobile_app: { type: "integer" },
                            web_fallback: { type: "integer" },
                            unknown: { type: "integer" },
                          },
                        },
                        notificationsEnabled: { type: "boolean" },
                      },
                    },
                  },
                  pagination: { $ref: "#/components/schemas/PaginationMeta" },
                },
              },
            },
          },
          AdminQrNotificationsResponse: {
            type: "object",
            properties: {
              success: { type: "boolean", example: true },
              message: { type: "string", example: "Notification monitoring summary retrieved successfully" },
              data: {
                type: "object",
                properties: {
                  timezone: { type: "string", example: "Asia/Kolkata" },
                  range: {
                    type: "object",
                    properties: {
                      from: { type: "string", format: "date" },
                      to: { type: "string", format: "date" },
                    },
                  },
                  retention: { $ref: "#/components/schemas/BusinessAnalyticsRetention" },
                  queue: {
                    type: "object",
                    properties: {
                      assembling: { type: "integer" },
                      pending: { type: "integer" },
                      processing: { type: "integer" },
                      overduePending: { type: "integer" },
                      expiredProcessingLeases: { type: "integer" },
                      unfinishedFinalizations: { type: "integer" },
                    },
                  },
                  recentTerminalOutcomes: {
                    type: "object",
                    description: "`sent` means SMTP acceptance recorded by the app, NOT confirmed inbox delivery.",
                    properties: {
                      sent: { type: "integer" },
                      skipped: { type: "integer" },
                      dead: { type: "integer" },
                    },
                  },
                  preferencesSummary: {
                    type: "object",
                    properties: {
                      businessesWithAlertsEnabled: { type: "integer" },
                      cooldownModeCount: { type: "integer" },
                      dailyDigestModeCount: { type: "integer" },
                    },
                  },
                  quota: {
                    type: "object",
                    properties: {
                      hourly: {
                        type: "object",
                        properties: {
                          used: { type: "integer" },
                          limit: { type: "integer" },
                          remaining: { type: "integer" },
                          resetAt: { type: "string", format: "date-time" },
                          timezone: { type: "string", example: "UTC" },
                        },
                      },
                      daily: {
                        type: "object",
                        properties: {
                          used: { type: "integer" },
                          limit: { type: "integer" },
                          remaining: { type: "integer" },
                          resetAt: { type: "string", format: "date-time" },
                          timezone: { type: "string", example: "Asia/Kolkata" },
                        },
                      },
                    },
                  },
                  worker: {
                    type: "object",
                    properties: {
                      configuredEnabled: { type: "boolean" },
                      runtimeHealth: { type: "string", example: "unknown" },
                    },
                  },
                },
              },
            },
          },
          OwnerBusinessResponse: {
            type: "object",
            properties: {
              success: { type: "boolean", example: true },
              message: { type: "string", example: "Operation completed successfully" },
              data: {
                type: "object",
                properties: {
                  business: { $ref: "#/components/schemas/OwnerBusiness" },
                },
              },
            },
          },
          PublicBusinessOwner: {
            type: "object",
            description: "Safe public owner summary derived from approved matching Member profile (never includes ownerMemberId, ownerUserId, email, mobile, homeAddress, postalCode, or coordinates).",
            properties: {
              fullName: { type: "string", example: "Rajat Laddha" },
              gotra: { type: "string", example: "Laddha (Maheshwari)" },
              kshetra: { type: "string", nullable: true, example: "Annapurna" },
              location: { $ref: "#/components/schemas/CoarseLocation" },
              profilePhoto: {
                type: "string",
                description: "Included only when member visibility.showProfilePhoto is not false and profilePhoto is set.",
              },
            },
          },
          PublicBusiness: {
            type: "object",
            description: "Publicly eligible business projection. Excludes owner IDs, hidden contact fields, personal Member mobile/email/homeAddress, private location postalCode/coordinates, and all moderation/internal fields.",
            properties: {
              id: { type: "string", example: "676a6b8c4e1a2b3c4d5e6f80" },
              name: { type: "string", example: "Laddha Silk Emporium" },
              designation: { type: "string", example: "Founder & Partner" },
              category: { type: "string", example: "Textiles & Garments" },
              kshetra: { type: "string", nullable: true, example: "Annapurna" },
              location: { $ref: "#/components/schemas/CoarseLocation" },
              description: { type: "string" },
              address: {
                type: "string",
                description: "Included ONLY when visibility.showAddress is true.",
              },
              mapUrl: {
                type: "string",
                description: "Included ONLY when visibility.showAddress is true.",
              },
              website: { type: "string" },
              logoUrl: { type: "string" },
              products: { type: "array", items: { type: "string" } },
              businessHours: {
                allOf: [{ $ref: "#/components/schemas/BusinessHours" }],
                nullable: true,
              },
              communityOffer: {
                allOf: [{ $ref: "#/components/schemas/PublicCommunityOffer" }],
                description: "Included ONLY when communityOffer.enabled is true.",
              },
              businessPhone: {
                type: "string",
                description: "Included ONLY when visibility.showBusinessPhone is true and value is set.",
              },
              whatsappNumber: {
                type: "string",
                description: "Included ONLY when visibility.showWhatsappNumber is true and value is set.",
              },
              isPrimary: { type: "boolean", example: false },
              owner: { $ref: "#/components/schemas/PublicBusinessOwner" },
              createdAt: { type: "string", format: "date-time", nullable: true },
            },
          },
          PublicBusinessesListResponse: {
            type: "object",
            properties: {
              success: { type: "boolean", example: true },
              message: { type: "string", example: "Businesses directory retrieved successfully" },
              data: {
                type: "object",
                properties: {
                  businesses: {
                    type: "array",
                    items: { $ref: "#/components/schemas/PublicBusiness" },
                  },
                  pagination: { $ref: "#/components/schemas/PaginationMeta" },
                },
              },
            },
          },
          PublicBusinessDetailResponse: {
            type: "object",
            properties: {
              success: { type: "boolean", example: true },
              message: { type: "string", example: "Business details retrieved successfully" },
              data: {
                type: "object",
                properties: {
                  business: { $ref: "#/components/schemas/PublicBusiness" },
                },
              },
            },
          },
          OwnerBusinessesListResponse: {
            type: "object",
            properties: {
              success: { type: "boolean", example: true },
              message: { type: "string", example: "Your businesses retrieved successfully" },
              data: {
                type: "object",
                properties: {
                  businesses: {
                    type: "array",
                    items: { $ref: "#/components/schemas/OwnerBusiness" },
                  },
                  pagination: { $ref: "#/components/schemas/PaginationMeta" },
                },
              },
            },
          },
          MemberProfileResponse: {
            type: "object",
            properties: {
              success: { type: "boolean", example: true },
              message: { type: "string", example: "Member profile retrieved successfully" },
              data: {
                type: "object",
                properties: {
                  profile: { $ref: "#/components/schemas/MemberProfile" },
                },
              },
            },
          },
          ErrorResponse: {
            type: "object",
            properties: {
              success: { type: "boolean", example: false },
              message: { type: "string", example: "Route not found" },
              code: { type: "string", example: "ROUTE_NOT_FOUND" },
              requestId: { type: "string" },
              details: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    field: { type: "string" },
                    message: { type: "string" },
                  },
                },
              },
            },
          },
        },
      },
    },
    apis: [routesGlob, moduleRoutesGlob],
  });
}
