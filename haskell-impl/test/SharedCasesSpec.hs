module SharedCasesSpec (spec) where

import Data.List (isSuffixOf, sort)
import qualified Data.Vector.Unboxed as V
import Processor
import System.Directory (listDirectory)
import Test.Hspec

-- | The example programs in spec/cases, which the C++ tests also run.
casesDirectory :: FilePath
casesDirectory = "../spec/cases/"

spec :: Spec
spec = describe "Shared example programs" $ do
    rows <- runIO $ map words . filter (not . isComment) . lines
        <$> readFile (casesDirectory ++ "results.txt")
    it "has one expected result for every program" $ do
        files <- listDirectory casesDirectory
        sort (concatMap (take 1) rows) `shouldBe` sort (filter (".csv" `isSuffixOf`) files)
    mapM_ checkRow rows
  where
    isComment line = null (words line) || take 1 line == "#"

checkRow :: [String] -> Spec
checkRow (file : limit : expected) = it file $ do
    program <- nibbles <$> readFile (casesDirectory ++ file)
    run (initProgram (createDevice program)) (read limit) `shouldBe` expected
checkRow row = it (unwords row) $ expectationFailure "malformed row in results.txt"

-- | Run to HALT or the limit and describe the result like a row of results.txt.
run :: Device -> Int -> [String]
run initial limit = go initial 0 []
  where
    go state steps output
        | steps == limit = describeRun "step_limit" state steps output
        | halted = describeRun "halted" next (steps + 1) emitted
        | otherwise = go next (steps + 1) emitted
      where
        (next, info, halted) = stepProgram state
        operand = memory state V.! fromIntegral ((pc state + 1) `mod` 16)
        emitted = if info == NoOutput then output else operand : output
    describeRun termination state steps output =
        [ termination, show steps, list (reverse output), list (V.toList (memory state))
        , show (r0 state), show (r1 state), show (pc state), show (outputCount state) ]

list :: [Byte] -> String
list [] = "-"
list values = map (\c -> if c == ' ' then ',' else c) (unwords (map show values))

nibbles :: String -> [Byte]
nibbles = map read . words . map (\c -> if c == ',' then ' ' else c)
