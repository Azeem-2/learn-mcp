-- A person belongs to a company once, so a role check can never find two different roles.
create unique index "member_organizationId_userId_uidx" on "member" ("organizationId", "userId");
