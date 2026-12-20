import Protobuf from "../../shared/generated/proto/longest_string/v1/transport_pb.js";
import runsProtobuf from "../../shared/generated/proto/longest_string/v1/runs_pb.js";

export const {
  AccountSessionResponse,
  ApiError,
  CandidateRange,
  Campaign,
  CampaignListResponse,
  ConfigurationResponse,
  ContributionLeaderboardResponse,
  ContributionRow,
  ContributionTotals,
  ContributorProfileResponse,
  CurrentWinnerLeaderboardResponse,
  CurrentWinningProgram,
  DevMagicLinkRequest,
  DevMagicLinkResponse,
  Evaluator,
  ProgramLengthWinners,
  PersonalWinnersResponse,
  SetAliasRequest,
  SetAliasResponse,
  SetProfileVisibilityRequest,
  SetProfileVisibilityResponse,
  ValidatedWinner,
  WinnerContributor,
  WinnerLeaderboardResponse,
} = Protobuf;

export { runsProtobuf };
